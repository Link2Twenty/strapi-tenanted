import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { createMysqlDatabase, withRoot } from '../../scripts/lib/mysql.mts';
import { hostOf, startPlayground } from '../helpers/playground.mts';
import type { Playground } from '../helpers/playground.mts';
import type { RowDataPacket } from 'mysql2/promise';

const TENANT = 'plugin::strapi-tenanted.tenant';

/** The processes that another one started, and that still run */
const listChildren = (parent: number): number[] =>
  execFileSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' })
    .trim()
    .split('\n')
    .map((line) => line.trim().split(/\s+/).map(Number))
    .filter(([, ppid]) => ppid === parent)
    .map(([pid]) => pid);

const isRunning = (pid: number) => {
  try {
    return process.kill(pid, 0);
  } catch {
    return false;
  }
};

const waitFor = async (isDone: () => unknown, seconds: number, message: string) => {
  const end = Date.now() + seconds * 1000;
  while (!(await isDone())) {
    assert.ok(Date.now() < end, message);
    await sleep(50);
  }
};

describe('A server that crashes', () => {
  let app: Playground;

  before(async () => {
    app = await startPlayground();
    await app.createTenants('acme', 'globex');
  });

  after(() => app?.stop());

  it('stops after the requests of other tenants, and says whose mistake it was', async () => {
    const { port, stopped } = await app.startFragileServer();
    const request = (tenant: string, path: string) =>
      app.requestHost(hostOf(tenant), path, { port }).catch(({ code }) => ({ status: code }));

    const started = Date.now();
    // Like a browser, this keeps its connection open for the next request
    const agent = new http.Agent({ keepAlive: true });
    const slow = app.requestHost(hostOf('globex'), '/test-slow', { port, agent });
    await sleep(200);
    const crashed = await request('acme', '/test-crash');
    assert.equal(crashed.status, 500);
    // A load balancer sends new ones to another server
    assert.equal((await request('globex', '/_health')).status, 'ECONNREFUSED');

    const { status, json } = await slow;
    assert.deepEqual([status, json], [200, { courses: 0 }]);
    const { code, output } = await stopped;
    // It didn't wait for the request that nobody was going to answer
    assert.ok(Date.now() - started < 6000, `Took ${Date.now() - started} ms`);
    assert.equal(code, 1);
    assert.match(output, /\[acme\] \[strapi-tenanted\] Nothing caught this error.*A mistake in a/);
    assert.match(output, /fragile-server\.mts:\d+/);
    assert.match(output, /Strapi has been shut down/);
    assert.doesNotMatch(output, /Did not stop properly/);
  });

  it('does not wait forever for a request that hangs', async () => {
    const { port, stopped } = await app.startFragileServer();
    const request = (tenant: string, path: string) =>
      app.requestHost(hostOf(tenant), path, { port }).catch(({ code }) => ({ status: code }));

    const stuck = request('globex', '/test-stuck');
    await sleep(200);
    const started = Date.now();
    await request('acme', '/test-crash');
    assert.equal((await stopped).code, 1);
    const took = Date.now() - started;
    assert.ok(took > 9000 && took < 16_000, `Took ${took} ms`);
    assert.equal((await stuck).status, 'ECONNRESET');
  });

  const countWaiting = () =>
    withRoot(async (client) => {
      const [rows] = await client.query<RowDataPacket[]>(
        "SELECT id FROM information_schema.processlist WHERE user = ? AND state LIKE 'Waiting%'",
        [app.databaseOf('halfway')]
      );
      return rows.length;
    });

  it('leaves no work on a tenant running, so another server can go on a minute later', async () => {
    const { port, process: server } = await app.startServerToKill();
    // Makes it hang, or it could be done before anyone looks
    const connection = await createMysqlDatabase(app.databaseOf('halfway'));
    await withRoot(async (client) => {
      const table = [connection.database, 'courses'];
      await client.query('CREATE TABLE ??.?? (id INT PRIMARY KEY)', table);
      await client.query('LOCK TABLES ??.?? WRITE', table);

      const { status } = await app.requestControl('/api/strapi-tenanted/tenants', {
        method: 'POST',
        port,
        token: app.apiToken,
        body: { id: 'halfway', hostname: hostOf('halfway'), connection },
      });
      assert.equal(status, 202);
      await waitFor(() => listChildren(server.pid!).length > 0, 20, 'It never started');
      const [migration] = listChildren(server.pid!);
      await waitFor(async () => (await countWaiting()) > 0, 20, 'It never connected');
      server.kill('SIGKILL');
      await waitFor(() => !isRunning(migration), 5, 'It went on without its server');

      await client.query('UNLOCK TABLES');
      await client.query('DROP TABLE ??.??', table);
    });

    const find = async () =>
      (await app.requestControl('/api/strapi-tenanted/tenants/halfway', { token: app.apiToken }))
        .json.data;
    assert.equal((await find()).isInterrupted, false);
    assert.equal((await app.change('halfway', 'retry')).status, 409);

    // As if a minute went by
    await app.tenancy.runInControlDatabase(() =>
      app.strapi.db.query(TENANT).updateMany({
        where: { tenantId: 'halfway' },
        data: { updatedAt: new Date(Date.now() - 61_000) },
      })
    );
    assert.equal((await find()).isInterrupted, true);
    assert.equal((await app.change('halfway', 'retry')).status, 202);
    const tenant = await app.waitForTenant('halfway');
    assert.equal(tenant.status, 'ready', tenant.error!);
    assert.equal((await app.request('halfway', '/admin/init')).status, 200);
  });
});
