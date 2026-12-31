import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

import { cleanMysql, prepareMysql, server, startMysql } from '../../scripts/lib/mysql.mjs';
import { playground, strapiBin } from '../../scripts/lib/playground.mjs';
import {
  cleanPostgres,
  preparePostgres,
  server as postgresServer,
  startPostgres,
} from '../../scripts/lib/postgres.mjs';
import { cleanS3, prepareS3, startS3 } from '../../scripts/lib/s3.mjs';

export const PASSWORD = 'Password123!';
export const CONTROL_HOST = 'root.example.test';
export const INTERNAL_KEY = 'integration-test-internal-key-value';

const cli = path.join(playground, 'node_modules/strapi-tenanted/bin/strapi-tenanted.mjs');

export const hostOf = (tenant) => `${tenant}.example.test`;

export const findFreePort = async () => {
  const probe = http.createServer().listen(0, '127.0.0.1');
  await new Promise((resolve) => probe.once('listening', resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
};

// Starts the playground on a random port with its own databases, and returns helpers for
// testing it over HTTP. It has a root user and no tenants. Tests create those through the API.
export const startPlayground = async ({ s3 = false, postgres = false, settings = {} } = {}) => {
  if (postgres) startPostgres();
  else startMysql();
  const databaseServer = postgres ? postgresServer : server;
  const cleanDatabases = postgres ? cleanPostgres : cleanMysql;

  const prefix = `t${crypto.randomBytes(3).toString('hex')}-`;
  const env = {
    NODE_ENV: 'test',
    STRAPI_TELEMETRY_DISABLED: 'true',
    DATABASE_CLIENT: postgres ? 'postgres' : 'mysql',
    DATABASE_HOST: databaseServer.host,
    DATABASE_PORT: String(databaseServer.port),
    DATABASE_PREFIX: prefix,
    DATABASE_NAME: `${prefix}root`,
    DATABASE_USERNAME: `${prefix}root`,
    DATABASE_PASSWORD: crypto.randomUUID(),
    PROVISIONER_USERNAME: `${prefix}creator`,
    PROVISIONER_PASSWORD: crypto.randomUUID(),
    CONTROL_HOSTNAMES: CONTROL_HOST,
    PUBLIC_URL: `https://${CONTROL_HOST}`,
    // Where the tests receive webhooks. "localhost" is the same machine, but tenants can't use it
    ALLOWED_PRIVATE_HOSTS: '127.0.0.1',
    INTERNAL_KEY,
    UPLOAD_PROVIDER: s3 ? 'aws-s3' : 'local',
    TENANTS_DIRECTORY: `.tmp/${prefix}tenants`,
    S3_ENDPOINT: 'http://127.0.0.1:9010',
    S3_ACCESS_KEY_ID: 'playground',
    S3_SECRET_ACCESS_KEY: 'playground-secret',
    S3_BUCKET_PREFIX: prefix,
    ADMIN_JWT_SECRET: 'integration-test-admin-jwt-secret-value',
    JWT_SECRET: 'integration-test-users-permissions-jwt-secret',
    API_TOKEN_SALT: 'integration-test-api-token-salt-value',
    TRANSFER_TOKEN_SALT: 'integration-test-transfer-token-salt-value',
    ENCRYPTION_KEY: 'integration-test-encryption-key-value',
    APP_KEYS: 'testKeyA,testKeyB',
    HOST: '127.0.0.1',
    PORT: '0',
    ...settings,
  };
  if (postgres) {
    const { host, port } = databaseServer;
    const user = `${env.DATABASE_USERNAME}:${env.DATABASE_PASSWORD}`;
    env.DATABASE_URL = `postgres://${user}@${host}:${port}/${env.DATABASE_NAME}`;
  }
  Object.assign(process.env, env);
  await (postgres ? preparePostgres(env) : prepareMysql(env));
  if (s3) {
    startS3();
    await prepareS3(env);
  }
  const tenantsDirectory = path.join(playground, env.TENANTS_DIRECTORY);

  let strapi;
  const errors = [];
  const logged = [];
  let handleInTenant;
  const servers = [];
  const stop = async () => {
    for (const child of servers) child.kill('SIGKILL');
    await strapi?.destroy();
    fs.rmSync(tenantsDirectory, { recursive: true, force: true });
    await cleanDatabases(env);
    if (s3) await cleanS3(env);
  };

  try {
    const { createStrapi } = createRequire(path.join(playground, 'package.json'))('@strapi/strapi');
    strapi = createStrapi({ appDir: playground, distDir: path.join(playground, 'dist') });
    const logError = strapi.log.error.bind(strapi.log);
    strapi.log.error = (...args) => {
      errors.push(args);
      return logError(...args);
    };

    // What the plugin passes on to it
    const write = strapi.log.write.bind(strapi.log);
    strapi.log.write = (entry, ...args) => {
      logged.push(entry);
      return write(entry, ...args);
    };

    await strapi.load();
    // Ahead of the plugin's own middleware, so it handles a request that has no tenant
    strapi.server.app.middleware.unshift(async (ctx, next) => {
      if (ctx.path !== '/test-without-tenant') return next();
      ctx.body = await strapi.db
        .query('api::course.course')
        .count()
        .catch((error) => error.name);
    });
    // And one that runs as part of a tenant's request, like the app's own code
    strapi.server.use((ctx, next) =>
      ctx.path === '/test-in-tenant' ? handleInTenant(ctx) : next()
    );
    await strapi.listen();
  } catch (error) {
    await stop();
    throw error;
  }

  // Not fetch, because it doesn't allow setting the Host header
  const requestHost = (host, urlPath, options = {}) =>
    new Promise((resolve, reject) => {
      const {
        method = 'GET',
        token,
        cookie,
        body,
        form,
        forwardedHost,
        range,
        internal,
        origin,
        accept,
        agent = false,
      } = options;
      const headers = { host };
      for (const [name, value] of Object.entries(internal ?? {})) {
        headers[name ? `x-strapi-tenant-${name}` : 'x-strapi-tenant'] = value;
      }
      if (token) headers.authorization = `Bearer ${token}`;
      if (cookie) headers.cookie = cookie;
      if (range) headers.range = range;
      if (origin) headers.origin = origin;
      if (accept) headers.accept = accept;
      if (forwardedHost) headers['x-forwarded-host'] = forwardedHost;
      if (body !== undefined) headers['content-type'] = 'application/json';
      if (form) headers['content-type'] = form.type;

      const port = options.port ?? strapi.server.httpServer.address().port;
      const req = http.request(
        { host: '127.0.0.1', port, path: urlPath, method, headers, agent },
        async (res) => {
          try {
            const text = (await res.setEncoding('utf8').toArray()).join('');
            const isJson = res.headers['content-type']?.includes('json');
            const json = isJson ? JSON.parse(text) : text;
            const cookies = (res.headers['set-cookie'] ?? []).map((value) => value.split(';')[0]);
            resolve({
              status: res.statusCode,
              headers: res.headers,
              cookie: cookies.join('; '),
              json,
            });
          } catch (error) {
            reject(error);
          }
        }
      );
      req.on('error', reject);
      req.end(form?.data ?? (body === undefined ? undefined : JSON.stringify(body)));
    });

  const request = (tenant, urlPath, options) => requestHost(hostOf(tenant), urlPath, options);
  const requestControl = (urlPath, options) => requestHost(CONTROL_HOST, urlPath, options);

  const tenancy = strapi.service('plugin::strapi-tenanted.tenancy');

  // Runs a callback in a tenant's database, or in the control database without a tenant
  const runIn = (tenant, callback) =>
    tenant ? tenancy.run(tenant, callback) : tenancy.runInControlDatabase(callback);

  const createAdmin = async (tenant) => {
    const email = `admin-${crypto.randomUUID()}@example.com`;
    await runIn(tenant, async () => {
      const superAdmin = await strapi.service('admin::role').getSuperAdmin();
      await strapi.service('admin::user').create({
        firstname: 'Test',
        lastname: 'Admin',
        email,
        password: PASSWORD,
        isActive: true,
        roles: [superAdmin.id],
      });
    });
    return email;
  };

  const login = (tenant, email) =>
    requestHost(tenant ? hostOf(tenant) : CONTROL_HOST, '/admin/login', {
      method: 'POST',
      body: { email, password: PASSWORD },
    });

  const loginAsNewAdmin = async (tenant) => {
    const email = await createAdmin(tenant);
    const { status, json, cookie } = await login(tenant, email);
    assert.equal(status, 200);
    return { email, token: json.data.token, cookie };
  };

  const createApiToken = async (tenant, permissions) => {
    const { accessKey } = await runIn(tenant, () =>
      strapi.service('admin::api-token').create({
        name: crypto.randomUUID(),
        type: permissions ? 'custom' : 'full-access',
        permissions,
        lifespan: null,
      })
    );
    return accessKey;
  };

  const apiToken = await createApiToken(undefined);

  const waitForTenant = async (id) => {
    for (;;) {
      const { json } = await requestControl(`/api/strapi-tenanted/tenants/${id}`, {
        token: apiToken,
      });
      if (json.data.status !== 'provisioning') return json.data;
      await sleep(100);
    }
  };

  // Calls the API about one tenant, such as change('acme', 'pause')
  const change = (id, action, token = apiToken) =>
    requestControl(`/api/strapi-tenanted/tenants/${id}${action === 'delete' ? '' : `/${action}`}`, {
      method: action === 'delete' ? 'DELETE' : 'POST',
      token,
    });

  // Makes the 30 days that a deleted tenant is kept pass, and runs the job that removes it
  const removeForGood = async (id) => {
    await tenancy.runInControlDatabase(() =>
      strapi.db
        .query('plugin::strapi-tenanted.tenant')
        .update({ where: { tenantId: id }, data: { purgeAt: new Date(Date.now() - 1000) } })
    );
    await strapi.cron.jobs.find(({ name }) => name === 'strapi-tenanted:purge').job.invoke();
  };

  const postTenant = (body, token = apiToken) =>
    requestControl('/api/strapi-tenanted/tenants', { method: 'POST', token, body });

  // Creates tenants the way a script would, and waits until they are ready
  const createTenant = async (id, details = {}) => {
    const { status, json } = await postTenant({ id, hostname: hostOf(id), ...details });
    assert.equal(status, 202, JSON.stringify(json));
    const tenant = await waitForTenant(id);
    assert.equal(tenant.status, 'ready', tenant.error);
    return tenant;
  };
  const createTenants = (...ids) => Promise.all(ids.map((id) => createTenant(id)));

  // Uploads a file as an admin user, the way the media library does
  const upload = async (tenant, token, name, type, content) => {
    const boundary = crypto.randomUUID();
    const head = [
      `--${boundary}`,
      `Content-Disposition: form-data; name="files"; filename="${name}"`,
      `Content-Type: ${type}`,
      '',
      '',
    ].join('\r\n');
    const data = Buffer.concat([
      Buffer.from(head),
      Buffer.from(content),
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const { status, json } = await requestHost(tenant ? hostOf(tenant) : CONTROL_HOST, '/upload', {
      method: 'POST',
      token,
      form: { type: `multipart/form-data; boundary=${boundary}`, data },
    });
    assert.equal(status, 201, JSON.stringify(json));
    return json[0];
  };

  const allowPublic = (tenant, ...actions) =>
    tenancy.run(tenant, async () => {
      const role = await strapi.db
        .query('plugin::users-permissions.role')
        .findOne({ where: { type: 'public' } });
      for (const action of actions) {
        await strapi.db
          .query('plugin::users-permissions.permission')
          .create({ data: { action, role: role.id } });
      }
    });

  const startServer = async (args, settings = {}) => {
    const port = await findFreePort();
    const child = spawn(process.execPath, args, {
      cwd: playground,
      env: { ...process.env, PORT: String(port), ...settings },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    servers.push(child);
    let output = '';
    const stopped = new Promise((resolve) => {
      child.once('close', (code) => resolve({ code, output }));
    });
    child.stderr.on('data', (chunk) => (output += chunk));
    await new Promise((resolve, reject) => {
      child.once('exit', () => reject(new Error(`The other server stopped\n${output}`)));
      child.stdout.on('data', (chunk) => {
        output += chunk;
        if (output.includes('Strapi started successfully')) resolve();
      });
    });
    return { port, stopped };
  };

  // Starts a second Strapi on the same databases, like another server behind a load balancer
  const startAnotherServer = async (settings) =>
    (await startServer([strapiBin, 'start'], settings)).port;

  // The same, but it can go wrong. Resolves `stopped` with its exit code and what it logged
  const startFragileServer = () =>
    startServer([path.join(import.meta.dirname, 'fragile-server.mjs')]);

  return {
    strapi,
    tenancy,
    startupErrors: [...errors],
    logged,
    /** Handles a request to a tenant with a callback, in the context that the app's own code has */
    handleRequest: async (tenant, callback, options) => {
      handleInTenant = async (ctx) => {
        await callback(ctx);
        ctx.status = 204;
      };
      const response = await request(tenant, '/test-in-tenant', options);
      assert.equal(response.status, 204);
      return response;
    },
    stop,
    migrate: (...ids) =>
      promisify(execFile)(process.execPath, [cli, 'migrate', ...ids], { cwd: playground }),
    prefix,
    databaseOf: (id) => `${prefix}${id}`,
    apiToken,
    request,
    requestHost,
    requestControl,
    createAdmin,
    createApiToken,
    login,
    loginAsNewAdmin,
    postTenant,
    change,
    removeForGood,
    waitForTenant,
    createTenant,
    createTenants,
    upload,
    folderOf: (tenant) => path.join(tenantsDirectory, tenant, 'public'),
    env,
    allowPublic,
    startAnotherServer,
    startFragileServer,
  };
};
