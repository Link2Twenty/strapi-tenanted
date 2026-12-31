// Prepares Postgres for the tests. The plugin can't create databases there, so this does that as well.
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';

import { playground, root, run } from './playground.mjs';

export const server = { host: '127.0.0.1', port: 5433 };

export const startPostgres = () =>
  run('docker', ['compose', 'up', '--detach', '--wait', '--quiet-pull', 'postgres'], { cwd: root });

const withRoot = async (callback, database = 'postgres') => {
  const { Client } = createRequire(path.join(playground, 'package.json'))('pg');
  const client = new Client({
    ...server,
    user: 'postgres',
    password: 'playground',
    database,
  });
  await client.connect();
  try {
    return await callback(client);
  } finally {
    await client.end();
  }
};

/** Creates a database with a user of the same name. Returns how to connect to it */
export const createPostgresDatabase = (name, password = crypto.randomUUID()) =>
  withRoot(async (client) => {
    const id = client.escapeIdentifier(name);
    await client.query(`CREATE ROLE ${id} LOGIN PASSWORD ${client.escapeLiteral(password)}`);
    await client.query(`CREATE DATABASE ${id} OWNER ${id}`);
    // Everyone can connect to a new database by default
    await client.query(`REVOKE CONNECT ON DATABASE ${id} FROM PUBLIC`);
    return { ...server, database: name, user: name, password };
  });

/** Reads a database directly. Returns a list of rows */
export const queryPostgres = (database, sql) =>
  withRoot(async (client) => (await client.query(sql)).rows, database);

/** Creates the control database */
export const preparePostgres = (env) =>
  createPostgresDatabase(env.DATABASE_NAME, env.DATABASE_PASSWORD);

/** Deletes every database and user that was created with these settings */
export const cleanPostgres = (env) =>
  withRoot(async (client) => {
    const prefix = env.DATABASE_PREFIX;
    // Without this check, an empty prefix would match every database on the server
    if (!/^[a-z][a-z0-9]*-$/.test(prefix)) throw new Error(`Refusing the prefix "${prefix}"`);

    const find = async (sql) => (await client.query(sql, [`${prefix}%`])).rows;
    for (const { name } of await find(
      'SELECT datname AS name FROM pg_database WHERE datname LIKE $1'
    )) {
      await client.query(`DROP DATABASE ${client.escapeIdentifier(name)} WITH (FORCE)`);
    }
    for (const { name } of await find(
      'SELECT rolname AS name FROM pg_roles WHERE rolname LIKE $1'
    )) {
      await client.query(`DROP ROLE ${client.escapeIdentifier(name)}`);
    }
  });
