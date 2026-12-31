import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';

import { createApp, hostOf } from '../helpers/app.mts';
import type { App } from '../helpers/app.mts';

describe('List of tenants', () => {
  let app: App;
  let now: number;

  beforeEach(async () => {
    now = Date.now();
    mock.method(Date, 'now', () => now);
    app = await createApp({ tenants: ['acme'] });
    await app.migrate('acme');
    await app.migrate('globex');
  });

  afterEach(async () => {
    await app.stop();
    mock.restoreAll();
  });

  it('finds a tenant that another server added, without a restart', async () => {
    assert.equal(await app.request(hostOf('globex')), 404);
    await app.addTenant('globex');
    now += 1_001;
    assert.equal(await app.request(hostOf('globex')), 200);
  });

  it('notices when another server finishes setting a tenant up', async () => {
    await app.addTenant('globex', { state: 'provisioning' });
    await app.registry.refresh();
    assert.equal(await app.request(hostOf('globex')), 503);

    await app.tenancy.runInControlDatabase(() =>
      app.strapi.db
        .query('plugin::strapi-tenanted.tenant')
        .update({ where: { tenantId: 'globex' }, data: { state: 'ready' } })
    );
    assert.equal(await app.request(hostOf('globex')), 200);
  });

  it('does not read the list for every request to a made-up hostname', async () => {
    let queries = 0;
    app.tenancy.runInControlDatabase(() =>
      app.strapi.db.connection.client.on('query', () => (queries += 1))
    );
    now += 1_001;
    await Promise.all(Array.from({ length: 50 }, (_, i) => app.request(`x${i}.example.test`)));
    assert.equal(queries, 2);
  });

  it('keeps serving known tenants when the control database is down', async () => {
    await app.request(hostOf('acme'));
    await app.tenancy.runInControlDatabase(() => app.strapi.db.connection.destroy());
    now += 60_000;
    assert.equal(await app.request(hostOf('acme')), 200);
    assert.equal(await app.request('unknown.example.test'), 404);
  });

  it('stops serving a tenant that another server paused, within ten seconds', async () => {
    assert.equal(await app.request(hostOf('acme')), 200);
    await app.tenancy.runInControlDatabase(() =>
      app.strapi.db
        .query('plugin::strapi-tenanted.tenant')
        .update({ where: { tenantId: 'acme' }, data: { state: 'paused' } })
    );
    // Even for the first request after a quiet time
    now += 10_001;
    assert.equal(await app.request(hostOf('acme')), 503);
  });

  it('does not make every request wait for a control database that hangs', async (t) => {
    await app.request(hostOf('acme'));
    now += 10_001;
    const { client } = app.tenancy.runInControlDatabase(() => ({
      client: app.strapi.db.connection.client,
    }));
    t.mock.method(client, 'acquireConnection', () => new Promise(() => {}));

    const timeRequest = async () => {
      const started = performance.now();
      assert.equal(await app.request(hostOf('acme')), 200);
      return performance.now() - started;
    };
    assert.ok((await timeRequest()) >= 900);
    assert.ok((await timeRequest()) < 100);
  });
});
