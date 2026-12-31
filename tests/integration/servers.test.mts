import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { withRoot } from '../../scripts/lib/mysql.mts';
import { CONTROL_HOST, hostOf, startPlayground } from '../helpers/playground.mts';
import type { Playground } from '../helpers/playground.mts';
import type { RowDataPacket } from 'mysql2/promise';

const TENANTS = ['acme', 'globex', 'initech'];
const TOPIC = 'api::topic.topic';
const HEALTH = '/api/strapi-tenanted/health';
const MAX_CONNECTIONS = 4;

describe('Tenants on busy and on several servers', () => {
  let app: Playground;
  let ownPort: number;

  before(async () => {
    app = await startPlayground({
      settings: {
        MAX_CONNECTIONS: String(MAX_CONNECTIONS),
        // Every second
        RECORD_SCHEDULE: '* * * * * *',
        PATHS_WITHOUT_TENANT: '/robots.txt',
      },
    });
    await app.createTenants(...TENANTS);
    for (const tenant of TENANTS) await app.allowPublic(tenant, `${TOPIC}.find`);
  });

  after(() => app?.stop());

  it('share the database connections, however busy they are', async () => {
    const countOpen = () =>
      withRoot(async (connection) => {
        const [[{ open }]] = await connection.query<RowDataPacket[]>(
          'SELECT COUNT(*) AS open FROM information_schema.processlist WHERE user IN (?)',
          [TENANTS.map(app.databaseOf)]
        );
        return Number(open);
      });

    let isDone = false;
    const counts: number[] = [];
    const watch = (async () => {
      while (!isDone) counts.push(await countOpen());
    })();
    const answers = await Promise.all(
      TENANTS.flatMap((tenant) =>
        Array.from({ length: 60 }, () => app.request(tenant, '/api/topics'))
      )
    );
    isDone = true;
    await watch;

    assert.deepEqual([...new Set(answers.map(({ status }) => status))], [200]);
    // A connection that is closing can still be in MySQL's list for a moment
    assert.ok(Math.max(...counts) <= MAX_CONNECTIONS + 2, `${Math.max(...counts)} were open`);
    assert.ok(app.logged.some(({ message }) => message.includes('some have to wait')));
  });

  it('run each scheduled job once for each tenant', async () => {
    // One like this one, and one for a customer who needs a lot of the server
    [, ownPort] = await Promise.all([
      app.startAnotherServer(),
      app.startAnotherServer({ STRAPI_TENANT: 'acme' }),
    ]);
    const requestOwn = (tenant: string) =>
      app
        .requestHost(hostOf(tenant), '/api/topics', { port: ownPort })
        .then(({ status }) => status);
    assert.deepEqual(await Promise.all(['acme', 'globex'].map(requestOwn)), [200, 404]);

    const since = new Date().toISOString();
    await sleep(4500);
    const servers = new Set();
    for (const tenant of TENANTS) {
      const topics = await app.tenancy.run(tenant, () =>
        app.strapi.db.query(TOPIC).findMany({ where: { name: { $gt: since } } })
      );
      const runs = topics.map(({ name }) => name.split(' '));
      const times = runs.map(([time]) => time);
      assert.ok(times.length >= 3, `${tenant} only had ${times.length} runs`);
      assert.deepEqual(times, [...new Set(times)], `${tenant} had a run twice`);
      for (const [, pid] of runs) servers.add(pid);
    }
    assert.ok(servers.size > 1, 'One server did all the work');
  });

  it('only allow transfers where no other tenant notices', async () => {
    const admin = await app.loginAsNewAdmin('acme');
    const body = { name: 'Move', description: '', lifespan: null, permissions: ['pull'] };
    const createToken = (options?: object) =>
      app.request('acme', '/admin/transfer/tokens', {
        method: 'POST',
        token: admin.token,
        body,
        ...options,
      });
    assert.equal((await createToken()).status, 404);
    const { status, json } = await createToken({ port: ownPort });
    assert.equal(status, 201);

    // Strapi's command turns this into "Data transfer is not enabled on the remote host"
    const token = json.data.accessKey;
    const pull = await app.request('acme', '/admin/transfer/runner/pull', { token });
    assert.equal(pull.status, 404);
  });

  it('let the root user in, and out again, on whichever server a tenant is', async () => {
    const root = await app.loginAsNewAdmin();
    const { json } = await app.requestControl('/strapi-tenanted/tenants/acme/open', {
      method: 'POST',
      token: root.token,
    });
    const { pathname, search } = new URL(json.data.url);
    const { cookie } = await app.request('acme', `${pathname}${search}`, { port: ownPort });
    const token = cookie.match(/jwtToken=([^;]+)/)![1];
    const getStatus = async (port?: number) =>
      (await app.request('acme', '/admin/users/me', { token, port })).status;
    assert.deepEqual([await getStatus(ownPort), await getStatus()], [200, 200]);

    await app.tenancy.runInControlDatabase(() =>
      app.strapi.db
        .query('admin::user')
        .update({ where: { email: root.email }, data: { isActive: false } })
    );
    assert.deepEqual([await getStatus(ownPort), await getStatus()], [401, 401]);
  });

  it('answer the paths from the config for anyone, such as by IP address', async () => {
    const getStatus = async (host: string, path: string) =>
      (await app.requestHost(host, path)).status;
    assert.equal(await getStatus('10.0.0.5:1337', '/robots.txt'), 200);
    assert.equal(await getStatus('10.0.0.5:1337', '/api/topics'), 404);
    assert.equal(await getStatus(hostOf('acme'), '/api/topics'), 200);
  });

  it('say which tenant has a problem', async () => {
    const check = (token: string, host = CONTROL_HOST) => app.requestHost(host, HEALTH, { token });
    const token = await app.createApiToken(undefined, ['plugin::strapi-tenanted.tenants.health']);
    assert.deepEqual((await check(token)).json, {
      data: { isHealthy: true, tenants: 3, problems: [] },
    });

    await withRoot((connection) =>
      connection.query('DROP TABLE ??.strapi_database_schema', [app.databaseOf('globex')])
    );
    const { status, json } = await check(token);
    assert.equal(status, 503);
    assert.equal(json.data.isHealthy, false);
    assert.deepEqual(
      json.data.problems.map(({ id, hostname }: { id: string; hostname: string }) => [
        id,
        hostname,
      ]),
      [['globex', hostOf('globex')]]
    );

    // The admin panel shows the same
    const root = await app.loginAsNewAdmin();
    const panel = await app.requestControl('/strapi-tenanted/problems', { token: root.token });
    assert.equal(panel.status, 200);
    assert.deepEqual(panel.json.data, json.data.problems);

    // Load balancers must not take the server away from the others
    assert.equal((await app.requestControl('/_health')).status, 204);
  });

  it('only say so to those who may know', async () => {
    const other = await app.createApiToken(undefined, ['plugin::strapi-tenanted.tenants.find']);
    const atTenant = await app.createApiToken('acme');
    assert.equal((await app.requestControl(HEALTH)).status, 403);
    assert.equal((await app.requestControl(HEALTH, { token: other })).status, 403);
    assert.equal((await app.request('acme', HEALTH, { token: atTenant })).status, 403);
  });
});
