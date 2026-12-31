import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { hostOf, startPlayground } from '../helpers/playground.mts';
import type { Playground } from '../helpers/playground.mts';

describe('A mistake that Node.js cannot recover from', () => {
  let app: Playground;

  before(async () => {
    app = await startPlayground();
    await app.createTenants('acme', 'globex');
  });

  after(() => app?.stop());

  it('stops the server after the requests of other tenants, and says whose it was', async () => {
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
});
