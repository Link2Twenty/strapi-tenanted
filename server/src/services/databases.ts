import crypto from 'node:crypto';

import { mysql } from '../databases/mysql';
import { postgres } from '../databases/postgres';
import { getServerMessage } from '../utils/get-server-message';
import { getService } from '../utils/get-service';
import { describeDatabase } from '../utils/validation';

import type { Core } from '@strapi/strapi';
import type { PluginConfig } from '../config';
import type { DatabaseServer, Raw } from '../databases/types';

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

      const database = tenancy.openDatabase(connection);
      try {
        return JSON.stringify(await server.identify(database.connection, complete.schema));
      } catch (error) {
        const reason = getServerMessage(error) ?? (error as Error).message;
        throw new Error(`Could not open the database: ${reason}`, { cause: error });
      } finally {
        await database.destroy();
      }
    },

    /** Removes a database that `create` made, and its user. This can't be undone */
    drop: ({ database, user }: Record<string, unknown>): Promise<void> =>
      connect('remove the database', (server, raw) =>
        server.drop(raw, String(database), String(user))
      ),
  };
};

export default createDatabases;
