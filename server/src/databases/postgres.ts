import type { DatabaseServer } from './types';

export const postgres: DatabaseServer = {
  async create(raw, name, password) {
    // Postgres doesn't take a password as a separate value here
    await raw(`CREATE ROLE ?? LOGIN PASSWORD '${password}'`, [name]);
    try {
      // Only a member can make a database for someone else, and remove it later
      await raw('GRANT ?? TO CURRENT_USER', [name]);
      // The usual template can have things in it that were added to this server
      await raw(`CREATE DATABASE ?? OWNER ?? TEMPLATE template0 ENCODING 'UTF8'`, [name, name]);
      try {
        // By default, everyone can connect to a new database, and so could the other tenants' users
        await raw('REVOKE CONNECT ON DATABASE ?? FROM PUBLIC', [name]);
      } catch (error) {
        // Created just now and still empty
        await raw('DROP DATABASE ??', [name]);
        throw error;
      }
    } catch (error) {
      await raw('DROP ROLE ??', [name]);
      throw error;
    }
    // Every new database has this schema, while the one in config/database can have another name
    return { database: name, user: name, password, schema: 'public' };
  },

  async drop(raw, database, user) {
    // Other servers can still have connections open, which would stop this
    await raw('DROP DATABASE IF EXISTS ?? WITH (FORCE)', [database]);
    await raw('DROP ROLE IF EXISTS ??', [user]);
  },

  async identify(connection, schema) {
    // Servers have an id too, but one that was copied from another keeps it. When it started is just
    // as exact, and every user can see it. As a number, because dates depend on the user's time zone.
    const { rows } = await connection.raw(
      `SELECT extract(epoch FROM pg_postmaster_start_time())::text AS started,
        current_database() AS name, current_schema() AS schema`
    );
    const [{ started, name, schema: defaultSchema }] = rows;
    // Strapi can keep to one schema, so a database can have room for several tenants
    return [started, name, schema ?? defaultSchema];
  },
};
