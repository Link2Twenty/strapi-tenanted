// Prepares MySQL for the playground and the tests. The plugin creates the tenants' databases itself.
import mysql from 'mysql2/promise';

import { root, run } from './playground.mjs';

const host = process.env.MYSQL_HOST;

export const server = {
  host: host || '127.0.0.1',
  port: Number(process.env.MYSQL_PORT || (host ? 3306 : 3307)),
  // Only safe because these servers are throwaway ones on this machine or a CI runner
  allowPublicKeyRetrieval: true,
};

/** Starts the container, unless MYSQL_HOST points at another server */
export const startMysql = () => {
  if (host) return;
  run('docker', ['compose', 'up', '--detach', '--wait', '--quiet-pull', 'mysql'], { cwd: root });
};

export const withRoot = async (callback) => {
  const connection = await mysql.createConnection({
    ...server,
    user: 'root',
    password: process.env.MYSQL_ROOT_PASSWORD || 'playground',
  });
  try {
    return await callback(connection);
  } finally {
    await connection.end();
  }
};

/**
 * Creates the control database, and a user that can only create databases and users whose names start
 * with the prefix. These are the same statements as in the README.
 */
export const prepareMysql = (env) =>
  withRoot(async (connection) => {
    const { DATABASE_NAME: database, DATABASE_USERNAME: user, PROVISIONER_USERNAME: creator } = env;

    await connection.query('CREATE DATABASE IF NOT EXISTS ?? CHARACTER SET utf8mb4', [database]);
    await connection.query('CREATE USER IF NOT EXISTS ? IDENTIFIED BY ?', [
      user,
      env.DATABASE_PASSWORD,
    ]);
    await connection.query('GRANT ALL PRIVILEGES ON ??.* TO ?', [database, user]);

    await connection.query('CREATE USER IF NOT EXISTS ? IDENTIFIED BY ?', [
      creator,
      env.PROVISIONER_PASSWORD,
    ]);
    await connection.query('GRANT CREATE USER ON *.* TO ?', [creator]);
    await connection.query('GRANT ALL PRIVILEGES ON ??.* TO ? WITH GRANT OPTION', [
      `${env.DATABASE_PREFIX}%`,
      creator,
    ]);
  });

/** Deletes everything that prepareMysql and the plugin created with these settings */
export const cleanMysql = (env) =>
  withRoot(async (connection) => {
    const prefix = env.DATABASE_PREFIX;
    // Without this check, an empty prefix would match every database on the server
    if (!/^[a-z][a-z0-9]*-$/.test(prefix)) throw new Error(`Refusing the prefix "${prefix}"`);

    const [databases] = await connection.query(
      'SELECT schema_name AS name FROM information_schema.schemata WHERE schema_name LIKE ?',
      [`${prefix}%`]
    );
    const [users] = await connection.query(
      'SELECT user AS name FROM mysql.user WHERE user LIKE ?',
      [`${prefix}%`]
    );
    for (const name of [env.DATABASE_NAME, ...databases.map((row) => row.name)]) {
      await connection.query('DROP DATABASE IF EXISTS ??', [name]);
    }
    const names = [
      env.DATABASE_USERNAME,
      env.PROVISIONER_USERNAME,
      ...users.map((row) => row.name),
    ];
    for (const name of names) await connection.query('DROP USER IF EXISTS ?', [name]);
  });
