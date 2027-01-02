import assert from 'node:assert/strict';
import { lookup } from 'node:dns/promises';
import { after, before, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import mysql from 'mysql2/promise';

import { server, withRoot } from '../../scripts/lib/mysql.mts';
import {
  CONTROL_HOST,
  hostOf,
  INTERNAL_KEY,
  PASSWORD,
  startPlayground,
} from '../helpers/playground.mts';
import type { Playground, Response } from '../helpers/playground.mts';
import type { PluginConfig } from '../../server/src/config/index.ts';

const API = '/api/strapi-tenanted/tenants';
const ADMIN_API = '/strapi-tenanted/tenants';
const ACTION = 'plugin::strapi-tenanted.tenants';

describe('Managing tenants in the playground', () => {
  let app: Playground;
  let otherServer: number;
  let created: Response;
  let existing: mysql.ConnectionOptions;
  let moved: Response;

  before(async () => {
    app = await startPlayground();
    // It is already running when the tenants below are created
    otherServer = await app.startAnotherServer();

    created = await app.postTenant({
      id: 'acme',
      hostname: hostOf('acme'),
      associatedHostnames: ['app.acme.test'],
      admin: { email: 'ann@acme.test', firstname: 'Ann', lastname: 'Lee' },
    });
    await app.createTenants('globex');
    await app.waitForTenant('acme');

    const database = app.databaseOf('existing');
    existing = { database, user: database, password: 'their-password' };
    await withRoot(async (client) => {
      await client.query('CREATE DATABASE ??', [database]);
      await client.query('CREATE USER ? IDENTIFIED BY ?', [database, existing.password]);
      await client.query('GRANT ALL PRIVILEGES ON ??.* TO ?', [database, database]);
    });
    // Takes a few seconds, so the other tests run in the meantime
    const body = { id: 'moved', hostname: hostOf('moved'), connection: existing };
    moved = await app.postTenant(body);
  });

  after(() => app?.stop());

  describe('with the API', () => {
    it('creates a tenant and says how far it got, without a restart', async () => {
      assert.equal(created.status, 202);
      const { registrationUrl, createdAt, ...tenant } = created.json.data;
      assert.ok(createdAt);
      assert.deepEqual(tenant, {
        id: 'acme',
        hostname: hostOf('acme'),
        associatedHostnames: ['app.acme.test'],
        status: 'provisioning',
        error: null,
        isInterrupted: false,
        isUpdating: false,
        isUnused: true,
        purgeAt: null,
        configPaths: [],
        disabledPlugins: [],
      });
      assert.match(registrationUrl, /^https:\/\/acme\.example\.test\/admin\/auth\/register\?/);

      const list = await app.requestControl(API, { token: app.apiToken });
      assert.deepEqual(
        list.json.data
          .slice(0, 2)
          .map(({ id, status }: { id: string; status: string }) => [id, status]),
        [
          ['acme', 'ready'],
          ['globex', 'ready'],
        ]
      );
      const init = await app.request('acme', '/admin/init');
      assert.equal(init.status, 200);
      assert.equal(init.json.data.hasAdmin, true);
      // Only for looking the tenant up
      assert.equal((await app.requestHost('app.acme.test', '/admin/init')).status, 404);
    });

    it('serves new tenants from a server that was already running', async () => {
      const { json } = await app.request('acme', '/admin/init', { port: otherServer });
      assert.equal(json.data.hasAdmin, true);
      assert.equal((await app.request('unknown', '/', { port: otherServer })).status, 404);
    });

    it('lets the first admin user choose a password with the link, once', async () => {
      const { searchParams } = new URL(created.json.data.registrationUrl);
      const register = () =>
        app.request('acme', '/admin/register', {
          method: 'POST',
          body: {
            registrationToken: searchParams.get('registrationToken'),
            userInfo: { firstname: 'Ann', lastname: 'Lee', password: PASSWORD },
          },
        });
      assert.equal((await register()).status, 200);
      assert.equal((await register()).status, 400);
      assert.equal((await app.login('acme', 'ann@acme.test')).status, 200);
      assert.equal((await app.login('globex', 'ann@acme.test')).status, 400);
    });

    it('creates the first admin user with a password, so nobody has to set anything up', async () => {
      const password = 'Chosen-by-root-1';
      const admin = { email: 'Bob@Hooli.test', firstname: 'Bob', lastname: 'Ng', password };
      const { status, json } = await app.postTenant({
        id: 'hooli',
        hostname: hostOf('hooli'),
        admin,
      });
      assert.equal(status, 202);
      assert.equal(json.data.registrationUrl, undefined);
      assert.ok(!JSON.stringify(json).includes(password));
      const tenant = await app.waitForTenant('hooli');
      assert.equal(tenant.status, 'ready', tenant.error!);

      // Without this, the admin panel would start with a page for creating the first user
      const init = await app.request('hooli', '/admin/init');
      assert.equal(init.json.data.hasAdmin, true);

      const login = await app.request('hooli', '/admin/login', {
        method: 'POST',
        body: { email: 'bob@hooli.test', password },
      });
      assert.equal(login.status, 200);
      const { token, user } = login.json.data;
      assert.equal(user.firstname, 'Bob');
      const me = await app.request('hooli', '/admin/users/me', { token });
      assert.deepEqual(
        me.json.data.roles.map(({ code }: { code: string }) => code),
        ['strapi-super-admin']
      );
      const elsewhere = { method: 'POST', body: { email: 'bob@hooli.test', password } };
      assert.equal((await app.request('acme', '/admin/login', elsewhere)).status, 400);
    });

    it('gives each tenant a MySQL user that can only open its own database', async () => {
      const [row] = await app.tenancy.runInControlDatabase(() =>
        app.strapi.db.connection('strapi_tenanted_tenants').where({ tenant_id: 'acme' })
      );
      const settings = JSON.parse(app.strapi.service('admin::encryption').decrypt(row.connection));
      assert.ok(!row.connection.includes(settings.password));

      const client = await mysql.createConnection({ ...server, ...settings });
      try {
        await client.query('SELECT * FROM courses');
        for (const id of ['globex', 'root']) {
          await assert.rejects(client.query('SELECT * FROM ??.courses', [app.databaseOf(id)]), {
            code: 'ER_TABLEACCESS_DENIED_ERROR',
          });
        }
      } finally {
        await client.end();
      }
    });

    it('explains what is wrong with a request', async () => {
      for (const [body, status, message] of [
        [{ id: 'Bad id', hostname: 'a.test' }, 400, /"id" must be/],
        [{ id: 'a', hostnames: ['a.test'] }, 400, /Unknown field "hostnames"/],
        [{ id: 'a' }, 400, /"hostname" is missing/],
        [{ id: 'acme', hostname: 'a.test' }, 409, /already used/],
        [{ id: 'a', hostname: 'app.acme.test' }, 409, /"app.acme.test" is already used/],
        [{ id: 'a', hostname: CONTROL_HOST }, 409, /already used/],
      ] as const) {
        const { status: actual, json } = await app.postTenant(body);
        assert.equal(actual, status, JSON.stringify(json));
        assert.match(json.error.message, message);
      }
      const missing = await app.requestControl(`${API}/missing`, { token: app.apiToken });
      assert.equal(missing.status, 404);
    });

    it('works from inside the network, with links that work outside of it', async () => {
      const internal = { '': 'control', key: INTERNAL_KEY };
      const token = app.apiToken;
      const list = await app.requestHost('strapi:1337', API, { token, internal });
      assert.ok(list.json.data.length >= 2);

      const admin = { email: 'a@example.com', firstname: 'A', lastname: 'B' };
      const { status, json } = await app.requestHost('strapi:1337', API, {
        method: 'POST',
        token,
        internal,
        body: { id: 'internal', hostname: hostOf('internal'), admin },
      });
      assert.equal(status, 202);
      const { origin } = new URL(json.data.registrationUrl);
      assert.equal(origin, `https://${hostOf('internal')}`);

      // The key says which database to use, not who is allowed to use it
      assert.equal((await app.requestHost('strapi:1337', API, { internal })).status, 403);
    });

    it('only accepts API tokens with the right permission', async () => {
      const readOnly = await app.createApiToken(undefined, [`${ACTION}.find`]);
      const body = { id: 'a', hostname: 'a.test' };

      assert.equal((await app.requestControl(API, { token: readOnly })).status, 200);
      assert.equal((await app.postTenant(body, readOnly)).status, 403);
      assert.equal((await app.postTenant(body, 'wrong')).status, 401);
      const anonymous = await app.requestControl(API, { method: 'POST', body });
      assert.equal(anonymous.status, 403);
    });

    it('does not take over a database that was left behind, and can try again', async () => {
      const database = app.databaseOf('initech');
      await withRoot((connection) => connection.query('CREATE DATABASE ??', [database]));

      // Two at the same time, and only one of them wins
      const body = { id: 'initech', hostname: hostOf('initech') };
      const statuses = await Promise.all([1, 2].map(() => app.postTenant(body)));
      assert.deepEqual(statuses.map(({ status }) => status).sort(), [202, 409]);

      const failed = await app.waitForTenant('initech');
      assert.equal(failed.status, 'failed');
      assert.match(failed.error!, /database exists/);
      assert.ok(!failed.error!.includes('IDENTIFIED'));
      assert.equal((await app.request('initech', '/admin/init')).status, 503);

      await withRoot((connection) => connection.query('DROP DATABASE ??', [database]));
      const retry = await app.requestControl(`${API}/initech/retry`, {
        method: 'POST',
        token: app.apiToken,
      });
      assert.equal(retry.status, 202);
      assert.equal((await app.waitForTenant('initech')).status, 'ready');

      // As if the other server had a new version of the app, with other content types
      await withRoot((connection) =>
        connection.query('UPDATE ??.strapi_database_schema SET hash = ?', [database, 'old'])
      );
      const init = () => app.request('initech', '/admin/init', { port: otherServer });
      assert.equal((await init()).status, 503);
      await app.migrate('initech');
      assert.equal((await init()).status, 200);
    });

    it('sets up a customer who already has a database', async () => {
      const { status, json } = moved;
      assert.equal(status, 202);
      assert.ok(!JSON.stringify(json).includes(existing.password!));
      assert.equal((await app.waitForTenant('moved')).status, 'ready');
      assert.equal((await app.request('moved', '/admin/init')).status, 200);

      for (const id of ['acme', 'root', 'existing']) {
        const connection = { ...existing, database: app.databaseOf(id) };
        const taken = await app.postTenant({ id: 'b', hostname: 'b.test', connection });
        assert.equal(taken.status, 409, id);
      }
    });

    it('recognizes a database that is already used by another address', async () => {
      const { address, family } = await lookup(server.host);
      // Another way to write the same address, so this works wherever MySQL is
      const host = family === 4 ? `::ffff:${address}` : address;
      assert.notEqual(host, server.host);

      const body = { id: 'b', hostname: 'b.test', connection: { ...existing, host } };
      const { status, json } = await app.postTenant(body);
      assert.equal(status, 409, JSON.stringify(json));
      assert.match(json.error.message, /already uses that database/);
    });

    it('stops a setup that hangs, and can finish it later', async () => {
      const { provisioning } = app.strapi.config.get<PluginConfig>('plugin::strapi-tenanted');
      const { maxMinutes } = provisioning;
      const database = app.databaseOf('locked');
      const countConnections = () =>
        withRoot(async (client) => {
          const [rows] = await client.query<mysql.RowDataPacket[]>(
            'SELECT id FROM information_schema.processlist WHERE user = ?',
            [database]
          );
          return rows.length;
        });

      await withRoot(async (client) => {
        await client.query('CREATE DATABASE ??', [database]);
        await client.query('CREATE USER ? IDENTIFIED BY ?', [database, 'their-password']);
        await client.query('GRANT ALL PRIVILEGES ON ??.* TO ?', [database, database]);
        // Strapi wants to add columns to this table, and has to wait for that
        await client.query('CREATE TABLE ??.courses (id INT PRIMARY KEY)', [database]);
        await client.query('LOCK TABLES ??.courses WRITE', [database]);

        provisioning.maxMinutes = 0.15;
        try {
          const connection = { database, user: database, password: 'their-password' };
          const body = { id: 'locked', hostname: hostOf('locked'), connection };
          assert.equal((await app.postTenant(body)).status, 202);
          const { status, error } = await app.waitForTenant('locked');
          assert.equal(status, 'failed');
          assert.match(error!, /took over 0\.15 minutes\. It was updating the database/);
        } finally {
          provisioning.maxMinutes = maxMinutes;
        }
        await client.query('UNLOCK TABLES');
        await client.query('DROP TABLE ??.courses', [database]);
      });

      // The process that was waiting is gone
      for (let tries = 0; (await countConnections()) > 0; tries += 1) {
        assert.ok(tries < 50, 'It is still connected');
        await sleep(100);
      }
      assert.equal((await app.change('locked', 'retry')).status, 202);
      assert.equal((await app.waitForTenant('locked')).status, 'ready');
    });
  });

  describe('as the root user', () => {
    type Session = { token: string; cookie: string; user: any };

    const open = (id: string, token: string) =>
      app.requestControl(`${ADMIN_API}/${id}/open`, { method: 'POST', token });

    // Follows a link, and returns who it signed in
    const enter = async (url: string): Promise<Partial<Session> & { status: number }> => {
      const { host, pathname, search } = new URL(url);
      const response = await app.requestHost(host, `${pathname}${search}`);
      if (response.status !== 302) return { status: response.status };

      assert.equal(response.headers.location, '/admin');
      const token = response.cookie.match(/jwtToken=([^;]+)/)![1];
      const me = await app.requestHost(host, '/admin/users/me', { token });
      return { status: 302, token, cookie: response.cookie, user: me.json.data };
    };

    it("only shows Strapi's diagnostics, which have the config in them, to the root user", async () => {
      const path = '/admin/debug-dump';
      const { token } = await app.loginAsNewAdmin('acme');
      const refused = await app.request('acme', path, { token });
      assert.equal(refused.status, 403);
      assert.ok(!JSON.stringify(refused.json).includes(CONTROL_HOST));
      assert.equal((await app.request('acme', path)).status, 401);

      const root = await app.loginAsNewAdmin();
      assert.equal((await app.requestControl(path, { token: root.token })).status, 200);
    });

    it('does not let the first visitor become the root user, or a tenant admin', async () => {
      for (const host of [CONTROL_HOST, hostOf('acme')]) {
        for (const path of ['/admin/register-admin', '/ADMIN/Register-Admin/']) {
          const { status } = await app.requestHost(host, path, {
            method: 'POST',
            body: {
              firstname: 'Eve',
              lastname: 'Eve',
              email: 'eve@example.com',
              password: PASSWORD,
            },
          });
          assert.equal(status, 403, `${host}${path}`);
        }
      }
    });

    it('signs in to any tenant without an account there', async () => {
      const { token } = await app.loginAsNewAdmin();
      for (const id of ['acme', 'globex']) {
        const { status, json } = await open(id, token);
        assert.equal(status, 200);

        const session = await enter(json.data.url);
        assert.equal(session.user.email, 'system@strapi-tenanted.invalid');
        assert.ok(
          session.user.roles.some(({ code }: { code: string }) => code === 'strapi-super-admin')
        );

        const refresh = { method: 'POST', cookie: session.cookie, body: {} };
        assert.equal((await app.request(id, '/admin/access-token', refresh)).status, 200);

        // The session is only for that tenant
        const other = id === 'acme' ? 'globex' : 'acme';
        const me = '/admin/users/me';
        assert.equal((await app.request(other, me, { token: session.token })).status, 401);
        assert.equal((await app.requestControl(me, { token: session.token })).status, 401);
      }
    });

    it('has to leave every tenant when they are turned off, or after a few hours', async () => {
      const [leaving, staying] = [await app.loginAsNewAdmin(), await app.loginAsNewAdmin()];
      const openFor = async ({ token }: { token: string }) =>
        enter((await open('acme', token)).json.data.url);
      const isIn = async ({ token, cookie }: Partial<Session>) => {
        const me = await app.request('acme', '/admin/users/me', { token });
        const refresh = { method: 'POST', cookie, body: {} };
        const renewed = await app.request('acme', '/admin/access-token', refresh);
        return [me.status, renewed.status];
      };
      const theirs = await openFor(leaving);
      const other = await openFor(staying);
      const tenantAdmin = await app.loginAsNewAdmin('acme');

      const { json } = await app.requestControl('/admin/users/me', { token: leaving.token });
      const turnedOff = await app.requestControl(`/admin/users/${json.data.id}`, {
        method: 'PUT',
        token: staying.token,
        body: { isActive: false },
      });
      assert.equal(turnedOff.status, 200);
      assert.deepEqual(await isIn(theirs), [401, 401]);
      assert.deepEqual(await isIn(other), [200, 200]);
      assert.deepEqual(await isIn(tenantAdmin), [200, 200]);

      const sessions = await app.tenancy.run('acme', () =>
        app.strapi.db.query('admin::session').findMany({ orderBy: { id: 'desc' } })
      );
      const lastsFor = (isRoot: boolean) => {
        const { absoluteExpiresAt } = sessions.find(
          ({ metadata }) => Boolean(metadata?.strapiTenantedRootUserId) === isRoot
        );
        return Math.round((new Date(absoluteExpiresAt).getTime() - Date.now()) / (60 * 60_000));
      };
      assert.equal(lastsFor(true), 4);
      assert.ok(lastsFor(false) > 24);
    });

    it('makes links that work once, for one tenant', async () => {
      const { token } = await app.loginAsNewAdmin();
      const { url } = (await open('acme', token)).json.data;

      const elsewhere = url.replace(hostOf('acme'), hostOf('globex'));
      assert.equal((await enter(elsewhere)).status, 403);
      assert.equal((await enter(url.replace(hostOf('acme'), CONTROL_HOST))).status, 403);
      assert.equal((await enter(url)).status, 302);
      assert.equal((await enter(url)).status, 403);
      assert.equal((await enter(`http://${hostOf('acme')}/strapi-tenanted/enter`)).status, 403);
    });

    it('gets back in after a tenant turns the system user off', async () => {
      const { token } = await app.loginAsNewAdmin();
      await app.tenancy.run('acme', () =>
        app.strapi.db.query('admin::user').update({
          where: { email: 'system@strapi-tenanted.invalid' },
          data: { isActive: false, roles: [] },
        })
      );
      const session = await enter((await open('acme', token)).json.data.url);
      assert.equal(session.user.isActive, true);
      assert.equal(session.user.roles[0].code, 'strapi-super-admin');
    });

    it("does not give a tenant's super admin any control over tenants", async () => {
      const { token } = await app.loginAsNewAdmin('acme');
      const apiToken = await app.createApiToken('acme');
      const body = { id: 'a', hostname: 'a.test' };

      const { json } = await app.request('acme', '/admin/users/me/permissions', { token });
      assert.ok(json.data.length > 0);
      assert.ok(
        !json.data.some(({ action }: { action: string }) =>
          action.startsWith('plugin::strapi-tenanted.')
        )
      );

      const attempts = [
        ['GET', ADMIN_API, token],
        ['POST', ADMIN_API, token, body],
        ['POST', `${ADMIN_API}/globex/open`, token],
        ['POST', `${ADMIN_API}/globex/pause`, token],
        ['DELETE', `${ADMIN_API}/globex`, token],
        ['PUT', `${ADMIN_API}/globex`, token, { hostname: 'a.test' }],
        ['GET', API, apiToken],
        ['POST', API, apiToken, body],
        ['DELETE', `${API}/globex`, apiToken],
        ['PUT', `${API}/globex`, apiToken, { hostname: 'a.test' }],
      ] as const;
      for (const [method, path, credentials, data] of attempts) {
        const options = { method, token: credentials, body: data };
        const own = await app.request('acme', path, options);
        assert.equal(own.status, 403, `${method} ${path} on their own hostname`);
        const control = await app.requestControl(path, options);
        assert.equal(control.status, 401, `${method} ${path} on the control hostname`);
      }

      // Even if they give themselves the permission, which Strapi lets any super admin do
      await app.tenancy.run('acme', async () => {
        const roles = app.strapi.service('admin::role');
        const { id } = await roles.getSuperAdmin();
        const actions = ['read', 'create', 'update', 'open', 'pause', 'delete'].map((name) => ({
          action: `${ACTION}.${name}`,
          subject: null,
          conditions: [],
          properties: {},
        }));
        await roles.addPermissions(id, actions);
      });
      const own = await app.request('acme', '/admin/users/me/permissions', { token });
      assert.ok(
        own.json.data.some(({ action }: { action: string }) => action === `${ACTION}.create`)
      );
      assert.equal((await app.request('acme', ADMIN_API, { token })).status, 403);
    });
  });
});
