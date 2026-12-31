import crypto from 'node:crypto';

import { getService } from '../utils/get-service';
import { describeDatabase } from '../utils/validation';

import type { Core } from '@strapi/strapi';
import type { PluginConfig } from '../config';

type Raw = (sql: string, bindings: string[]) => Promise<unknown>;
type Variable = { Variable_name: string; Value: string };
type Connection = Core.Strapi['db']['connection'];

// Together, these are different for every server, also for ones that were copied from each other
const SERVER_VARIABLES = ['server_uuid', 'hostname', 'port', 'lower_case_table_names'];

const identifyMysql = async (connection: Connection): Promise<unknown[]> => {
  const [variables]: Variable[][] = await connection.raw(
    'SHOW VARIABLES WHERE Variable_name IN (?, ?, ?, ?)',
    SERVER_VARIABLES
  );
  const [[{ name }]] = await connection.raw('SELECT DATABASE() AS name');
  const server = Object.fromEntries(variables.map((row) => [row.Variable_name, row.Value]));
  // Most servers don't care about case in the name of a database, except on Linux
  const isExact = server.lower_case_table_names === '0';
  return [server, isExact ? name : String(name).toLowerCase()];
};

const identifyPostgres = async (connection: Connection, schema: unknown): Promise<unknown[]> => {
  // Servers have an id too, but one that was copied from another keeps it. When it started is just as
  // exact, and every user can see it. As a number, because dates depend on the user's time zone.
  const { rows } = await connection.raw(
    `SELECT extract(epoch FROM pg_postmaster_start_time())::text AS started,
      current_database() AS name, current_schema() AS schema`
  );
  const [{ started, name, schema: defaultSchema }] = rows;
  // Strapi can keep to one schema, so a database can have room for several tenants
  return [started, name, schema ?? defaultSchema];
};

/** Creates and removes tenants' databases, as the MySQL user that is only allowed to do that */
const createDatabases = ({ strapi }: { strapi: Core.Strapi }) => {
  const tenancy = getService(strapi, 'tenancy');
  const { provisioning } = strapi.config.get<PluginConfig>('plugin::strapi-tenanted');

  const connect = async <T>(purpose: string, callback: (raw: Raw) => Promise<T>): Promise<T> => {
    if (!provisioning.connection) {
      throw new Error(`Could not ${purpose}: "provisioning.connection" is not set in the config`);
    }
    const server = tenancy.openDatabase({ ...provisioning.connection, database: undefined });
    try {
      return await callback(async (sql, bindings) => server.connection.raw(sql, bindings));
    } catch (error) {
      const { sqlMessage, code } = error as { sqlMessage?: string; code?: string };
      // The original error contains the SQL, and so the password of a new user
      // eslint-disable-next-line preserve-caught-error
      throw new Error(`Could not ${purpose}: ${sqlMessage ?? code ?? 'unknown error'}`);
    } finally {
      await server.destroy();
    }
  };

  return {
    /** Creates a database with a user that can only open that one. Returns how to connect to it */
    create(id: string): Promise<Record<string, unknown>> {
      const name = `${provisioning.databasePrefix}${id}`;
      const password = crypto.randomBytes(24).toString('base64url');

      return connect('create the database', async (raw) => {
        // Fails if either exists, so a new tenant never gets something that was left behind
        await raw('CREATE DATABASE ?? CHARACTER SET utf8mb4', [name]);
        try {
          await raw('CREATE USER ? IDENTIFIED BY ?', [name, password]);
          await raw('GRANT ALL PRIVILEGES ON ??.* TO ?', [name, name]);
        } catch (error) {
          // Created just now and still empty. Without this, trying again would fail.
          await raw('DROP DATABASE ??', [name]);
          throw error;
        }
        return { database: name, user: name, password };
      });
    },

    /**
     * Describes which database a connection really opens. One server can be reached by several names and
     * addresses, so this asks the server who it is. With SQLite, there is only the name of the file.
     */
    async identify(connection: Record<string, unknown>): Promise<string> {
      const { client } = strapi.db.dialect;
      const complete = tenancy.completeConnection(connection);
      if (client !== 'mysql' && client !== 'postgres') return describeDatabase(complete);

      const database = tenancy.openDatabase(connection);
      try {
        const identity =
          client === 'mysql'
            ? await identifyMysql(database.connection)
            : await identifyPostgres(database.connection, complete.schema);
        return JSON.stringify(identity);
      } catch (error) {
        const { sqlMessage, message } = error as Error & { sqlMessage?: string };
        throw new Error(`Could not open the database: ${sqlMessage ?? message}`, { cause: error });
      } finally {
        await database.destroy();
      }
    },

    /** Removes a database that `create` made, and its user. This can't be undone */
    drop: ({ database, user }: Record<string, unknown>): Promise<void> =>
      connect('remove the database', async (raw) => {
        await raw('DROP DATABASE IF EXISTS ??', [String(database)]);
        await raw('DROP USER IF EXISTS ?', [String(user)]);
      }),
  };
};

export default createDatabases;
