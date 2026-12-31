import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { plugin } from '../helpers/plugin.mts';
import { createApp } from '../helpers/app.mts';
import type { App } from '../helpers/app.mts';
import type { Core } from '@strapi/strapi';
import type { Services } from '../../server/src/services/index.ts';

/** The plugin adds "tenantsAtOnce" to it */
type CronTask = Parameters<Core.Strapi['cron']['add']>[0][string];

const NOON = new Date('2030-01-01T12:00:00.000Z');
const LATER = new Date('2030-01-01T12:01:00.000Z');

describe('Scheduled jobs', () => {
  let app: App;
  let servers: Services['jobs'][];
  let seen: string[];

  const see = (): any => seen.push(app.tenancy.current()!.id);
  const count = (id: string) => seen.filter((other) => other === id).length;

  beforeEach(async () => {
    seen = [];
    app = await createApp({ tenants: ['acme', 'globex', 'initech'] });
    await Promise.all(['acme', 'globex', 'initech'].map(app.migrate));
    // Two that share a control database, like two servers do
    servers = [1, 2].map(() => plugin.services.jobs({ strapi: app.strapi }));
  });

  afterEach(async () => {
    mock.restoreAll();
    await app.stop();
  });

  it('run once for each tenant, whichever server gets there first', async () => {
    const task = async () => {
      see();
      await sleep(5);
    };
    await Promise.all(servers.map((server) => server.runForEachTenant('a', NOON, 1, task)));
    assert.deepEqual(seen.toSorted(), ['acme', 'globex', 'initech']);

    // A server whose clock is behind
    await servers[1].runForEachTenant('a', NOON, 1, task);
    assert.equal(seen.length, 3);
    await servers[1].runForEachTenant('a', LATER, 1, task);
    await servers[1].runForEachTenant('b', NOON, 1, task);
    assert.equal(seen.length, 9);
  });

  it('do not start again for a tenant where the last run is still going', async () => {
    let finish;
    const slow = new Promise((resolve) => (finish = resolve));
    const task = () => {
      see();
      return app.tenancy.current()!.id === 'acme' && count('acme') === 1 ? slow : undefined;
    };

    const first = servers[0].runForEachTenant('a', NOON, 3, task);
    await sleep(20);
    await servers[1].runForEachTenant('a', LATER, 3, task);
    assert.deepEqual([count('acme'), count('globex')], [1, 2]);

    finish!();
    await first;
    await servers[1].runForEachTenant('a', new Date(+LATER + 60_000), 3, task);
    assert.deepEqual([count('acme'), count('globex')], [2, 3]);
  });

  it('run again on another server if theirs stopped halfway', async () => {
    let now = +NOON;
    mock.method(Date, 'now', () => now);
    const stuck = servers[0].runForEachTenant('a', NOON, 1, () => {
      see();
      return new Promise(() => {});
    });
    void stuck;
    while (seen.length === 0) await sleep(2);

    now += 59_000;
    await servers[1].runForEachTenant('a', new Date(+NOON + 1000), 1, see);
    assert.equal(count('acme'), 1);
    now += 2_000;
    await servers[1].runForEachTenant('a', new Date(+NOON + 2000), 1, see);
    assert.equal(count('acme'), 2);
  });

  it('run for as many tenants at once as the job allows', async () => {
    let running = 0;
    let most = 0;
    const task = async () => {
      running += 1;
      most = Math.max(most, running);
      await sleep(10);
      running -= 1;
    };
    app.strapi.cron.add({
      one: { task, options: '* * * * *' },
      three: { task, options: '* * * * *', tenantsAtOnce: 3 } as CronTask,
    });

    await app.jobs.one.task({}, NOON);
    assert.equal(most, 1);
    await app.jobs.three.task({}, NOON);
    assert.equal(most, 3);
  });

  it('can have the same schedule, and be started by hand', async () => {
    app.strapi.cron.add({ '0 * * * *': (): any => seen.push('first') });
    const first = app.jobs['0 * * * *'];
    app.strapi.cron.add({ '0 * * * *': (): any => seen.push('second') });

    await first({}, NOON);
    await app.jobs['0 * * * *']({}, NOON);
    assert.deepEqual([count('first'), count('second')], [3, 3]);

    const now = Date.now();
    mock.method(Date, 'now', () => now);
    await first();
    await first();
    assert.equal(count('first'), 9);
  });

  it('are still the same job after they were removed and added again', async () => {
    const add = () => app.strapi.cron.add({ a: { task: see, options: '* * * * *' } });
    add();
    await app.jobs.a.task({}, NOON);
    app.strapi.cron.remove('a');
    add();
    await app.jobs.a.task({}, NOON);
    assert.equal(seen.length, 3);
  });

  it('go on after a failure, and say which tenant it was', async () => {
    app.logged.length = 0;
    await servers[0].runForEachTenant('a', NOON, 1, () => {
      see();
      if (app.tenancy.current()!.id === 'acme') throw new Error('Broken');
    });
    assert.equal(seen.length, 3);
    assert.deepEqual(
      app.logged.map(({ tenant, message }) => [tenant, message]),
      [['acme', '[acme] Cron job "a" failed']]
    );
  });

  it('stop with the server', async () => {
    await servers[0].runForEachTenant('a', NOON, 1, () => {
      see();
      servers[0].stop();
    });
    assert.equal(seen.length, 1);
  });

  it('are forgotten when the tenant is removed', async () => {
    await servers[0].runForEachTenant('a', NOON, 1, see);
    await app.lifecycle.delete('acme');
    mock.method(Date, 'now', () => +NOON);
    await app.lifecycle.purgeDue();
    assert.deepEqual((await app.rows('job')).map(({ tenantId }) => tenantId).sort(), [
      'globex',
      'initech',
    ]);
  });
});

describe('Scheduled jobs in a process for a single tenant', () => {
  it('only run for that tenant, and not if another server already did', async () => {
    const app = await createApp({ pinned: 'acme' });
    await Promise.all(['acme', 'globex'].map(app.migrate));
    try {
      const seen: string[] = [];
      const task = (): any => seen.push(app.tenancy.current()!.id);
      app.strapi.cron.add({ a: { task, options: '* * * * *' } });

      await app.jobs.a.task({}, NOON);
      await plugin.services.jobs({ strapi: app.strapi }).runForEachTenant('a', NOON, 1, task);
      assert.deepEqual(seen, ['acme']);
      assert.equal(app.jobs['strapi-tenanted:purge'], undefined);
    } finally {
      await app.stop();
    }
  });
});
