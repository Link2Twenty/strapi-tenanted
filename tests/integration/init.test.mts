import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseEnv } from 'node:util';

import { cleanMysql, server as mysql, startMysql, withRoot } from '../../scripts/lib/mysql.mts';
import { playground, strapiBin } from '../../scripts/lib/playground.mts';
import { server as postgres, startPostgres, withPostgres } from '../../scripts/lib/postgres.mts';
import { findFreePort, PASSWORD } from '../helpers/playground.mts';
import type { Env } from '../../scripts/lib/playground.mts';

const cli = path.join(playground, 'node_modules/strapi-tenanted/dist/cli/strapi-tenanted.mjs');
const EMAIL = 'root@example.com';

// What a new Strapi project has in its config folder
const CONFIG: Record<string, string> = {
  admin: `({ env }) => ({
    auth: { secret: env('ADMIN_JWT_SECRET') },
    apiToken: { salt: env('API_TOKEN_SALT') },
    transfer: { token: { salt: env('TRANSFER_TOKEN_SALT') } },
    secrets: { encryptionKey: env('ENCRYPTION_KEY') },
    // Nobody built it
    serveAdminPanel: false,
  })`,
  database: `({ env }) => ({
    connection: {
      client: env('DATABASE_CLIENT', 'sqlite'),
      connection: {
        ...(env('DATABASE_URL') && { connectionString: env('DATABASE_URL') }),
        host: env('DATABASE_HOST', 'localhost'),
        port: env.int('DATABASE_PORT'),
        database: env('DATABASE_NAME', 'strapi'),
        user: env('DATABASE_USERNAME', 'strapi'),
        password: env('DATABASE_PASSWORD', 'strapi'),
        ssl: false,
        allowPublicKeyRetrieval: env.bool('ALLOW_KEY', true),
      },
    },
  })`,
  middlewares: `[
    'strapi::logger', 'strapi::errors', 'strapi::security', 'strapi::cors', 'strapi::poweredBy',
    'strapi::query', 'strapi::body', 'strapi::session', 'strapi::favicon', 'strapi::public',
  ]`,
  plugins: `({ env }) => (env.bool('PUT_FIRST', false) ? { 'strapi-tenanted': { enabled: true } } : {})`,
  server: `({ env }) => ({
    host: '127.0.0.1',
    port: env.int('PORT', 1337),
    app: { keys: env.array('APP_KEYS') },
  })`,
};

/** A project that was just made, with the plugin installed and nothing set up */
const createProject = (settings: Env) => {
  const dir = path.join(playground, '.tmp', `init-${crypto.randomBytes(4).toString('hex')}`);
  for (const folder of ['config', 'public/uploads', 'src/api', 'database/migrations']) {
    fs.mkdirSync(path.join(dir, folder), { recursive: true });
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(playground, 'package.json'), 'utf8'));
  const names = ['@strapi/strapi', '@strapi/plugin-users-permissions', 'strapi-tenanted'];
  const dependencies = Object.fromEntries(names.map((name) => [name, manifest.dependencies[name]]));
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'new-project', version: '0.0.0', dependencies })
  );
  fs.symlinkSync(path.join(playground, 'node_modules'), path.join(dir, 'node_modules'));
  for (const [name, text] of Object.entries(CONFIG)) {
    fs.writeFileSync(path.join(dir, 'config', `${name}.js`), `module.exports = ${text};\n`);
  }
  const secrets = ['APP_KEYS', 'ADMIN_JWT_SECRET', 'API_TOKEN_SALT', 'TRANSFER_TOKEN_SALT'];
  const env = {
    STRAPI_TELEMETRY_DISABLED: 'true',
    ...Object.fromEntries([...secrets, 'JWT_SECRET'].map((name) => [name, `secret-${name}`])),
    ...settings,
  };
  fs.writeFileSync(
    path.join(dir, '.env'),
    Object.entries(env)
      .map(([name, value]) => `${name}=${value}\n`)
      .join('')
  );

  const run = (args: string[], extra: Env = {}) =>
    new Promise<{ code: number; output: string }>((resolve) => {
      const environment = { PATH: process.env.PATH, HOME: process.env.HOME, ...extra };
      const options = { cwd: dir, env: environment as NodeJS.ProcessEnv };
      execFile(process.execPath, args, options, (error, stdout, stderr) =>
        resolve({ code: error ? Number(error.code) : 0, output: `${stdout}${stderr}` })
      );
    });

  return {
    dir,
    run,
    readEnv: () => parseEnv(fs.readFileSync(path.join(dir, '.env'), 'utf8')) as Env,
    init: (args: string[], extra?: Env) => run([cli, 'init', ...args], extra),
  };
};

type Kind = {
  settings: Env;
  admin: { user: string; password: string };
  start(): void;
  /** Runs SQL as someone who can do anything, and returns the first column */
  read(sql: string): Promise<string[]>;
  clean(name: string): Promise<void>;
  databases: string;
  users: string;
  createUser: (name: string) => string;
  dropUser: (name: string) => string;
};

const KINDS: Record<string, Kind> = {
  MySQL: {
    settings: {
      DATABASE_CLIENT: 'mysql',
      DATABASE_HOST: mysql.host,
      DATABASE_PORT: String(mysql.port),
      DATABASE_NAME: 'their_old_one',
    },
    admin: { user: 'root', password: process.env.MYSQL_ROOT_PASSWORD || 'playground' },
    start: startMysql,
    read: (sql) =>
      withRoot(async (client) => {
        const [rows] = await client.query({ sql, rowsAsArray: true });
        return Array.isArray(rows) ? (rows as unknown as string[][]).map(([value]) => value) : [];
      }),
    clean: (name) =>
      cleanMysql({
        DATABASE_PREFIX: `${name}-`,
        DATABASE_NAME: `${name}_control`,
        DATABASE_USERNAME: `${name}_control`,
        PROVISIONER_USERNAME: `${name}_provisioner`,
      }),
    databases: 'SELECT schema_name FROM information_schema.schemata',
    users: 'SELECT user FROM mysql.user',
    createUser: (name) => `CREATE USER ${name} IDENTIFIED BY 'x'`,
    dropUser: (name) => `DROP USER ${name}`,
  },
  'Postgres, with a DATABASE_URL': {
    settings: {
      DATABASE_CLIENT: 'postgres',
      // The way to let it start before other plugins
      PUT_FIRST: 'true',
      DATABASE_URL: `postgres://someone:else@${postgres.host}:${postgres.port}/their_old_one`,
    },
    admin: { user: 'postgres', password: 'playground' },
    start: startPostgres,
    read: (sql) =>
      withPostgres(async (client) =>
        (await client.query(sql)).rows.map((row) => String(Object.values(row)[0]))
      ),
    clean: (name) =>
      withPostgres(async (client) => {
        const find = async (sql: string) => (await client.query(sql)).rows.map((row) => row.name);
        const like = `LIKE '${name}%'`;
        for (const database of await find(
          `SELECT datname AS name FROM pg_database WHERE datname ${like}`
        )) {
          await client.query(`DROP DATABASE "${database}" WITH (FORCE)`);
        }
        const roles = await find(`SELECT rolname AS name FROM pg_roles WHERE rolname ${like}`);
        if (roles.length > 0) {
          await client.query(`DROP ROLE ${roles.map((role) => `"${role}"`).join(', ')}`);
        }
      }),
    databases: 'SELECT datname FROM pg_database',
    users: 'SELECT rolname FROM pg_roles',
    createUser: (name) => `CREATE ROLE ${name}`,
    dropUser: (name) => `DROP ROLE ${name}`,
  },
};

for (const [label, kind] of Object.entries(KINDS)) {
  describe(`A new project with ${label}`, () => {
    const name = `t${crypto.randomBytes(3).toString('hex')}`;
    const flags = ['--control-hostname', 'root.localhost', '--name', name];
    const login = ['--database-user', kind.admin.user];
    const password = { DATABASE_ADMIN_PASSWORD: kind.admin.password };
    let project: ReturnType<typeof createProject>;
    let strapi: ChildProcess | undefined;
    let original: Env;

    const list = async () => {
      const isOurs = (found: string) => found.startsWith(name);
      const [databases, users] = [await kind.read(kind.databases), await kind.read(kind.users)];
      return { databases: databases.filter(isOurs).sort(), users: users.filter(isOurs).sort() };
    };

    before(async () => {
      kind.start();
      project = createProject({ ...kind.settings, PORT: String(await findFreePort()) });
      original = project.readEnv();
    });

    after(async () => {
      strapi?.kill('SIGKILL');
      fs.rmSync(project.dir, { recursive: true, force: true });
      await kind.clean(name);
    });

    it('is left as it was if something goes wrong', async () => {
      const taken = `${name}_provisioner`;
      await kind.read(kind.createUser(taken));
      const attempts = [
        [await project.init(flags), /needs --control-hostname, --database-user and/],
        [
          await project.init([...flags, ...login], { DATABASE_ADMIN_PASSWORD: 'wrong' }),
          /Could not connect to/,
        ],
        [
          await project.init([...flags, ...login], { ...password, TENANTED_DATABASE_PREFIX: 'x-' }),
          /TENANTED_DATABASE_PREFIX is set outside of \.env/,
        ],
        // Only after it made the control database
        [await project.init([...flags, ...login], password), /choose others with "--name"/],
      ] as const;
      for (const [{ code, output }, message] of attempts) {
        assert.equal(code, 1, output);
        assert.match(output, message);
      }
      assert.deepEqual(await list(), { databases: [], users: [taken] });
      assert.deepEqual(project.readEnv(), original);
      await kind.read(kind.dropUser(taken));
    });

    if (kind === KINDS.MySQL) {
      it('is told what to do if MySQL wants a secure connection, like a new one does', async () => {
        const { code, output } = await project.init([...flags, ...login], {
          ...password,
          ALLOW_KEY: 'false',
        });
        assert.equal(code, 1, output);
        // MySQL remembers the password of someone who was there before, so it can be either of the two
        assert.match(output, /(as "root"|can't sign in).*add "allowPublicKeyRetrieval: true"/);
        assert.deepEqual(await list(), { databases: [], users: [] });
        assert.deepEqual(project.readEnv(), original);
      });
    }

    it('is ready for a root user after one command', async () => {
      const { code, output } = await project.init([...flags, ...login], password);
      assert.equal(code, 0, output);
      assert.match(output, /Create the root user with "STRAPI_TENANT=control npx strapi/);
      assert.match(output, /http:\/\/root\.localhost:\d+\/admin/);
      assert.match(output, /your old database has content, it is still there/);

      const env = project.readEnv();
      assert.ok(!output.includes(env.TENANTED_PROVISIONER_PASSWORD));
      assert.ok(env.ENCRYPTION_KEY.length >= 32);
      assert.ok(!Object.values(env).includes(kind.admin.password));
      assert.deepEqual(await list(), {
        databases: [`${name}_control`],
        users: [`${name}_control`, `${name}_provisioner`],
      });

      const again = await project.init([...flags, ...login], password);
      assert.equal(again.code, 1);
      assert.match(again.output, /already set up/);
      assert.deepEqual(project.readEnv(), env);
    });

    it('then starts, and can create a tenant', async () => {
      const created = await project.run(
        [
          ...[strapiBin, 'admin:create-user', '--email', EMAIL, '--password', PASSWORD],
          ...['--firstname', 'Root', '--lastname', 'User'],
        ],
        { STRAPI_TENANT: 'control' }
      );
      assert.equal(created.code, 0, created.output);

      strapi = spawn(process.execPath, [strapiBin, 'start'], {
        cwd: project.dir,
        env: { PATH: process.env.PATH, HOME: process.env.HOME } as NodeJS.ProcessEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let output = '';
      for (const stream of [strapi.stdout!, strapi.stderr!]) {
        stream.on('data', (chunk) => (output += chunk));
      }
      const end = Date.now() + 60_000;
      while (!output.includes('Strapi started successfully')) {
        assert.ok(Date.now() < end && strapi.exitCode === null, output);
        await sleep(100);
      }

      const request = (host: string, method: string, url: string, token?: string, body?: object) =>
        new Promise<{ status: number; json: any }>((resolve, reject) => {
          const headers = {
            host,
            'content-type': 'application/json',
            ...(token && { authorization: `Bearer ${token}` }),
          };
          http
            .request(
              { host: '127.0.0.1', port: project.readEnv().PORT, method, path: url, headers },
              async (res) => {
                const text = (await res.setEncoding('utf8').toArray()).join('');
                resolve({ status: res.statusCode!, json: text && JSON.parse(text) });
              }
            )
            .on('error', reject)
            .end(body && JSON.stringify(body));
        });
      const signIn = await request('root.localhost', 'POST', '/admin/login', undefined, {
        email: EMAIL,
        password: PASSWORD,
      });
      assert.equal(signIn.status, 200, JSON.stringify(signIn.json));
      const { token } = signIn.json.data;
      const tenants = '/strapi-tenanted/tenants';
      const added = await request('root.localhost', 'POST', tenants, token, {
        id: 'acme',
        hostname: 'acme.localhost',
      });
      assert.equal(added.status, 202, JSON.stringify(added.json));
      let tenant = added.json.data;
      while (tenant.status === 'provisioning') {
        await sleep(200);
        tenant = (await request('root.localhost', 'GET', `${tenants}/acme`, token)).json.data;
      }
      assert.equal(tenant.status, 'ready', tenant.error);
      assert.equal((await request('acme.localhost', 'GET', '/admin/init')).status, 200);
      assert.ok((await list()).databases.includes(`${name}-acme`));
    });
  });
}
