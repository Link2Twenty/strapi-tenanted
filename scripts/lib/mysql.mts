// Prepares MySQL for the playground and the tests. The plugin creates the tenants' databases itself.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import mysql from 'mysql2/promise';
import type { Connection, ConnectionOptions, RowDataPacket } from 'mysql2/promise';

import { root, run } from './playground.mts';
import type { Env } from './playground.mts';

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

/**
 * Starts the server that is only for one tenant. Returns how to connect to it, with the certificate that
 * signed its own one.
 */
export const startOtherMysql = () => {
  const service = 'mysql-other';
  run('docker', ['compose', 'up', '--detach', '--wait', '--quiet-pull', service], { cwd: root });
  const args = ['compose', 'exec', '-T', service, 'cat', '/var/lib/mysql/ca.pem'];
  const { status, stdout, stderr } = spawnSync('docker', args, { cwd: root, encoding: 'utf8' });
  if (status !== 0) throw new Error(`Could not read the certificate of ${service}: ${stderr}`);
  return { host: '127.0.0.1', port: 3308, ssl: { ca: stdout } };
};

export const withRoot = async <T,>(
  callback: (connection: Connection) => Promise<T>,
  settings?: ConnectionOptions
): Promise<T> => {
  const connection = await mysql.createConnection({
    ...(settings ?? server),
    user: 'root',
    password: (!settings && process.env.MYSQL_ROOT_PASSWORD) || 'playground',
  });
  try {
    return await callback(connection);
  } finally {
    await connection.end();
  }
};

/**
 * Creates the control database, and a user that can only create databases and users whose names start
 * with the prefix. These are the same statements as in Getting started.
 */
export const prepareMysql = (env: Env) =>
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

/**
 * Creates a database with a user of the same name, for a tenant who brings their own. Returns how to
 * connect to it.
 */
export const createMysqlDatabase = (
  name: string,
  settings?: ConnectionOptions,
  password: string = crypto.randomUUID()
) =>
  withRoot(async (connection) => {
    await connection.query('CREATE DATABASE ?? CHARACTER SET utf8mb4', [name]);
    await connection.query('CREATE USER ? IDENTIFIED BY ?', [name, password]);
    await connection.query('GRANT ALL PRIVILEGES ON ??.* TO ?', [name, name]);
    return { ...settings, database: name, user: name, password };
  }, settings);

/** Copies everything in a database to an empty one, like mysqldump does. Both are open already */
export const copyMysqlDatabase = async (from: Connection, to: Connection) => {
  const [tables] = await from.query<RowDataPacket[]>(
    'SHOW FULL TABLES WHERE Table_type = "BASE TABLE"'
  );
  await to.query('SET foreign_key_checks = 0');
  for (const [name] of tables.map(Object.values)) {
    const [[{ 'Create Table': sql }]] = await from.query<RowDataPacket[]>('SHOW CREATE TABLE ??', [
      name,
    ]);
    await to.query(sql);
    // As text, because the driver would turn dates and JSON into something else
    const [rows] = await from.query<RowDataPacket[]>({
      sql: 'SELECT * FROM ??',
      values: [name],
      rowsAsArray: true,
      typeCast: (field: { string(encoding: string): string | null }) => field.string('utf8'),
    });
    if (rows.length > 0) await to.query('INSERT INTO ?? VALUES ?', [name, rows]);
  }
};

/** Deletes everything that prepareMysql and the plugin created with these settings */
export const cleanMysql = (env: Env, settings?: ConnectionOptions) =>
  withRoot(async (connection) => {
    const prefix = env.DATABASE_PREFIX;
    // Without this check, an empty prefix would match every database on the server
    if (!/^[a-z][a-z0-9]*-$/.test(prefix)) throw new Error(`Refusing the prefix "${prefix}"`);

    const [databases] = await connection.query<RowDataPacket[]>(
      'SELECT schema_name AS name FROM information_schema.schemata WHERE schema_name LIKE ?',
      [`${prefix}%`]
    );
    const [users] = await connection.query<RowDataPacket[]>(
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
  }, settings);
