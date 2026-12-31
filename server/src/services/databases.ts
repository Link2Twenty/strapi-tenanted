import crypto from 'node:crypto';

import { mysql } from '../databases/mysql';
import { postgres } from '../databases/postgres';
import { getServerMessage } from '../utils/get-server-message';
import { getService } from '../utils/get-service';
import { describeDatabase } from '../utils/validation';

import type { Core } from '@strapi/strapi';
import type { PluginConfig } from '../config';
import type { DatabaseServer, Raw } from '../databases/types';
import type { Tenant } from './registry';

type Database = Core.Strapi['db'];

// Only in tenants' databases. Not a content type, because `strapi import` replaces what is in those
const OWNER_TABLE = 'strapi_tenanted_owner';

const SERVERS: Record<string, DatabaseServer | undefined> = { mysql, postgres };

/** Creates and removes tenants' databases, as the database user that is only there for that */
const createDatabases = ({ strapi }: { strapi: Core.Strapi }) => {
  const tenancy = getService(strapi, 'tenancy');
  const { provisioning } = strapi.config.get<PluginConfig>('plugin::strapi-tenanted');
  const { client } = strapi.db.dialect;
  const server = SERVERS[client];

  const connect = async <T>(
    purpose: string,
    callback: (server: DatabaseServer, raw: Raw) => Promise<T>
  ): Promise<T> => {
    if (!provisioning.connection) {
      throw new Error(`Could not ${purpose}: "provisioning.connection" is not set in the config`);
    }
    if (!server) throw new Error(`Could not ${purpose}: this only works with MySQL and Postgres`);

    const database = tenancy.openDatabase({
      ...provisioning.connection,
      // In MySQL, this user can't open the control database. In Postgres, everyone has to open one.
      ...(client === 'mysql' && { database: undefined }),
    });
    try {
      return await callback(server, async (sql, bindings = []) =>
        database.connection.raw(sql, bindings)
      );
    } catch (error) {
      const reason = getServerMessage(error) ?? (error as { code?: string }).code;
      // The original error contains the SQL, and so the password of a new user
      // eslint-disable-next-line preserve-caught-error
      throw new Error(`Could not ${purpose}: ${reason ?? 'unknown error'}`);
    } finally {
      await database.destroy();
    }
  };

  /** Opens a database that is not in use, just to look at it */
  const look = async <T>(
    connection: Record<string, unknown>,
    callback: (database: Database) => Promise<T>
  ): Promise<T> => {
    const database = tenancy.openDatabase(connection);
    try {
      return await callback(database);
    } catch (error) {
      const reason = getServerMessage(error) ?? (error as Error).message;
      throw new Error(`Could not open the database: ${reason}`, { cause: error });
    } finally {
      await database.destroy();
    }
  };

  const readOwner = async (database: Database): Promise<string | undefined> => {
    if (!(await database.getSchemaConnection().hasTable(OWNER_TABLE))) return undefined;
    const row = await database.getConnection(OWNER_TABLE).select('tenant_uid').first();
    return row?.tenant_uid;
  };

  return {
    /** Creates a database with a user that can only open that one. Returns how to connect to it */
    create(id: string): Promise<Record<string, unknown>> {
      const name = `${provisioning.databasePrefix}${id}`;
      const password = crypto.randomBytes(24).toString('base64url');
      return connect('create the database', (server, raw) => server.create(raw, name, password));
    },

    /**
     * Describes which database a connection really opens. One server can be reached by several names and
     * addresses, so this asks the server who it is. With SQLite, there is only the name of the file.
     */
    async identify(connection: Record<string, unknown>): Promise<string> {
      const complete = tenancy.completeConnection(connection);
      if (!server) return describeDatabase(complete);

      return look(connection, async (database) =>
        JSON.stringify(await server.identify(database.connection, complete.schema))
      );
    },

    /**
     * Notes whose database the current one is, in the database itself. A copy has the same note, so it
     * can be told apart from an empty database, or another tenant's.
     */
    async sign({ uid }: Tenant): Promise<void> {
      const { db } = strapi;
      const hasTable = () => db.getSchemaConnection().hasTable(OWNER_TABLE);
      if (!(await hasTable())) {
        try {
          await db.getSchemaConnection().createTable(OWNER_TABLE, (table) => {
            table.integer('id').primary();
            table.string('tenant_uid').notNullable();
          });
        } catch (error) {
          // Another process can have done this at the same time
          if (!(await hasTable())) throw error;
        }
      }
      if ((await readOwner(db)) === uid) return;
      await db
        .getConnection(OWNER_TABLE)
        .insert({ id: 1, tenant_uid: uid })
        .onConflict('id')
        .merge();
    },

    /** The uid of the tenant whose content a database has, if it has any */
    findOwner: (connection: Record<string, unknown>): Promise<string | undefined> =>
      look(connection, readOwner),

    /**
     * Removes a database that `create` made, and its user. This can't be undone. The user has the same
     * name, while the one in the connection can have been changed to someone else.
     */
    drop: ({ database }: Record<string, unknown>): Promise<void> =>
      connect('remove the database', (server, raw) => server.drop(raw, String(database))),
  };
};

export default createDatabases;
