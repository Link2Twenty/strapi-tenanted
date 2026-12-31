// Prepares Postgres for the tests. The plugin creates most of the tenants' databases itself.
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';

import { playground, root, run } from './playground.mts';
import type { Env } from './playground.mts';

/** The parts of the driver that this uses. It is a dependency of the playground, and not of this package */
type Client = {
  connect(): Promise<void>;
  end(): Promise<void>;
  on(event: 'error', listener: (error: Error) => void): unknown;
  // Tests know what they asked for
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  query(sql: string, values?: unknown[]): Promise<{ rows: Record<string, any>[] }>;
  escapeIdentifier(text: string): string;
  escapeLiteral(text: string): string;
};
type Settings = Record<string, unknown>;

export const server = { host: '127.0.0.1', port: 5433 };

export const startPostgres = () =>
  run('docker', ['compose', 'up', '--detach', '--wait', '--quiet-pull', 'postgres'], { cwd: root });

/** Opens a connection. Without other settings, it can do anything */
export const connectPostgres = async (settings?: Settings): Promise<Client> => {
  const { Client } = createRequire(path.join(playground, 'package.json'))('pg');
  const client: Client = new Client({
    ...server,
    user: 'postgres',
    password: 'playground',
    database: 'postgres',
    ...settings,
  });
  await client.connect();
  return client;
};

export const withPostgres = async <T,>(
  callback: (client: Client) => Promise<T>,
  settings?: Settings
): Promise<T> => {
  const client = await connectPostgres(settings);
  try {
    return await callback(client);
  } finally {
    await client.end();
  }
};

/** Returns a list of rows */
export const queryPostgres = (sql: string, settings?: Settings) =>
  withPostgres(async (client) => (await client.query(sql)).rows, settings);

/**
 * Creates a database with a user of the same name, for a customer who brings their own. Returns how to
 * connect to it.
 */
export const createPostgresDatabase = (name: string, password: string = crypto.randomUUID()) =>
  withPostgres(async (client) => {
    const id = client.escapeIdentifier(name);
    await client.query(`CREATE ROLE ${id} LOGIN PASSWORD ${client.escapeLiteral(password)}`);
    await client.query(`CREATE DATABASE ${id} OWNER ${id}`);
    await client.query(`REVOKE CONNECT ON DATABASE ${id} FROM PUBLIC`);
    return { ...server, database: name, user: name, password };
  });

/**
 * Creates the control database, and a user that can create databases and users. These are the same
 * statements as in Getting started.
 */
export const preparePostgres = async (env: Env) => {
  const { DATABASE_NAME: database, PROVISIONER_USERNAME: creator } = env;
  await createPostgresDatabase(database, env.DATABASE_PASSWORD);
  await withPostgres(async (client) => {
    const id = client.escapeIdentifier(creator);
    const password = client.escapeLiteral(env.PROVISIONER_PASSWORD);
    await client.query(`CREATE ROLE ${id} LOGIN PASSWORD ${password} CREATEDB CREATEROLE`);
    await client.query(`GRANT CONNECT ON DATABASE ${client.escapeIdentifier(database)} TO ${id}`);
  });
};

/** Deletes everything that preparePostgres and the plugin created with these settings */
export const cleanPostgres = (env: Env) =>
  withPostgres(async (client) => {
    const prefix = env.DATABASE_PREFIX;
    // Without this check, an empty prefix would match every database on the server
    if (!/^[a-z][a-z0-9]*-$/.test(prefix)) throw new Error(`Refusing the prefix "${prefix}"`);

    const find = async (sql: string) =>
      (await client.query(sql, [`${prefix}%`])).rows.map(({ name }) =>
        client.escapeIdentifier(name)
      );
    for (const id of await find('SELECT datname AS name FROM pg_database WHERE datname LIKE $1')) {
      await client.query(`DROP DATABASE ${id} WITH (FORCE)`);
    }
    // All together, because the one that creates the others is also a member of them
    const roles = await find('SELECT rolname AS name FROM pg_roles WHERE rolname LIKE $1');
    if (roles.length > 0) await client.query(`DROP ROLE ${roles.join(', ')}`);
  });
