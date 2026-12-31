import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';

import { createApp, hostOf } from '../helpers/app.mts';
import type { App } from '../helpers/app.mts';
import type { Tenant } from '../../server/src/services/registry.ts';

const DAY = 24 * 60 * 60_000;
const USERS_SECRET = 'plugin::users-permissions.jwtSecret';

describe('Pausing and deleting tenants', () => {
  let app: App;
  let now: number;

  const folderOf = (id: string) => path.join(app.dir, 'tenants', id);
  const getAcme = () => app.provisioner.find('acme');
  const requestAcme = () => app.request(hostOf('acme'));

  const waitFor = async (check: () => unknown) => {
    for (;;) {
      const result = await check();
      if (result) return result;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
  const create = async (id: string) => {
    await app.provisioner.create({
      id,
      hostname: hostOf(id),
      connection: app.connectionOf(id),
    });
    await waitFor(async () => (await app.provisioner.find(id)).status !== 'provisioning');
  };

  beforeEach(async () => {
    now = Date.now();
    mock.method(Date, 'now', () => now);
    app = await createApp({ tenants: [] });
    await create('acme');
    assert.equal(await requestAcme(), 200);
  });

  afterEach(async () => {
    await app.stop();
    mock.restoreAll();
  });

  it('pauses a tenant and starts it again', async () => {
    assert.equal((await app.lifecycle.pause('acme')).status, 'paused');
    assert.equal(await requestAcme(), 503);
    // It is still there for commands and for code that asks for it
    await app.tenancy.run('acme', () => app.courses().count());

    assert.equal((await app.lifecycle.resume('acme')).status, 'ready');
    assert.equal(await requestAcme(), 200);
  });

  it('does not run scheduled jobs for a tenant that is paused or deleted', async () => {
    const seen: string[] = [];
    const task = (): any => seen.push(app.tenancy.current()!.id);
    app.strapi.cron.add({ everyone: { task, options: '* * * * *' } });
    app.tenancy.run('acme', () => app.strapi.cron.add({ own: { task, options: '* * * * *' } }));
    const runJobs = async () => {
      seen.length = 0;
      await app.jobs.everyone.task();
      await app.jobs['acme:own'].task();
      return seen;
    };

    assert.deepEqual(await runJobs(), ['acme', 'acme']);
    await app.lifecycle.pause('acme');
    assert.deepEqual(await runJobs(), []);
    await app.lifecycle.delete('acme');
    assert.deepEqual(await runJobs(), []);
    await app.lifecycle.restore('acme');
    await app.lifecycle.resume('acme');
    assert.deepEqual(await runJobs(), ['acme', 'acme']);
  });

  it('keeps everything for 30 days after a tenant is deleted', async () => {
    const { status, purgeAt } = await app.lifecycle.delete('acme');
    assert.equal(status, 'deleted');
    assert.equal(Date.parse(purgeAt!), now + 30 * DAY);
    assert.equal(await requestAcme(), 404);

    now += 30 * DAY - 1000;
    await app.lifecycle.purgeDue();
    assert.equal((await getAcme()).status, 'deleted');
    assert.ok(fs.existsSync(folderOf('acme')));
    // Nobody else can take its place
    await assert.rejects(create('acme'), { status: 409 });

    assert.equal((await app.lifecycle.restore('acme')).status, 'ready');
    assert.equal((await getAcme()).purgeAt, null);
    assert.equal(await requestAcme(), 200);

    now += 31 * DAY;
    await app.lifecycle.purgeDue();
    assert.equal((await getAcme()).status, 'ready');
  });

  it('restores a paused tenant as paused', async () => {
    await app.lifecycle.pause('acme');
    await app.lifecycle.delete('acme');
    assert.equal((await app.lifecycle.restore('acme')).status, 'paused');
    assert.equal(await requestAcme(), 503);
  });

  it('removes a tenant for good after 30 days', async () => {
    await app.lifecycle.delete('acme');
    now += 30 * DAY;
    await app.lifecycle.purgeDue();

    await assert.rejects(getAcme(), { status: 404 });
    assert.deepEqual(await app.rows('hostname'), []);
    assert.equal(fs.existsSync(folderOf('acme')), false);
    // The plugin did not create this database, so it is not the plugin's to remove
    assert.ok(fs.existsSync(app.connectionOf('acme').filename));
  });

  it('does not let anything carry over to a new tenant with the same id', async () => {
    const readSecrets = () =>
      app.tenancy.run('acme', () => [
        app.strapi.config.get(USERS_SECRET),
        app.origins.admin.jwtSecret,
      ]);
    const task = () => assert.fail("The old tenant's job ran for the new one");
    app.tenancy.run('acme', () => app.strapi.cron.add({ own: { task, options: '* * * * *' } }));
    await app.tenancy.run('acme', () => app.courses().create({ data: { title: 'Old' } }));
    const before = readSecrets();

    await app.lifecycle.delete('acme');
    now += 30 * DAY;
    await app.lifecycle.purgeDue();
    fs.rmSync(app.connectionOf('acme').filename);
    await create('acme');

    // With the same secrets, the old tenant's tokens would still work
    for (const secret of readSecrets()) assert.ok(!before.includes(secret));
    assert.equal(await app.tenancy.run('acme', () => app.courses().count()), 0);
    await app.jobs['acme:own'].task();
  });

  it('removes a tenant that never worked straight away', async () => {
    app.provisioner.migrate = async () => {
      throw new Error('Broken');
    };
    await create('globex');
    assert.equal((await app.provisioner.find('globex')).status, 'failed');

    await app.lifecycle.delete('globex');
    await waitFor(async () => !(await app.rows('tenant')).some((row) => row.tenantId === 'globex'));
    assert.equal(fs.existsSync(folderOf('globex')), false);
  });

  it('keeps a tenant that used to work, even if it failed since', async () => {
    await app.tenancy.runInControlDatabase(() =>
      app.strapi.db
        .query('plugin::strapi-tenanted.tenant')
        .update({ where: { tenantId: 'acme' }, data: { state: 'failed' } })
    );
    const { status, purgeAt } = await app.lifecycle.delete('acme');
    assert.equal(status, 'deleted');
    assert.equal(Date.parse(purgeAt!), now + 30 * DAY);
  });

  it('tries again an hour later if a removal fails, and does not allow restoring it', async () => {
    let attempts = 0;
    const { storage } = app;
    const { tearDown } = storage;
    storage.tearDown = async () => {
      attempts += 1;
      throw new Error('Storage is down');
    };
    await app.lifecycle.delete('acme');
    now += 30 * DAY;
    // Two servers at the same time
    await Promise.all([app.lifecycle.purgeDue(), app.lifecycle.purgeDue()]);
    assert.equal(attempts, 1);

    const { status, error } = await getAcme();
    assert.equal(status, 'purging');
    assert.equal(error, 'Storage is down');
    await assert.rejects(app.lifecycle.restore('acme'), /being removed for good/);

    storage.tearDown = tearDown;
    await app.lifecycle.purgeDue();
    assert.equal((await getAcme()).status, 'purging');
    now += 60 * 60_000;
    await app.lifecycle.purgeDue();
    await assert.rejects(getAcme(), { status: 404 });
  });

  it('explains why something is not possible', async () => {
    const { pause, resume, restore } = app.lifecycle;
    await assert.rejects(resume('acme'), { status: 409, message: /because it is running/ });
    await assert.rejects(restore('acme'), { status: 409, message: /because it is running/ });
    await pause('acme');
    await assert.rejects(pause('acme'), { status: 409, message: /because it is paused/ });
    await app.lifecycle.delete('acme');
    for (const action of [pause, resume, app.lifecycle.delete, app.provisioner.retry]) {
      await assert.rejects(action('acme'), { status: 409, message: /because it is deleted/ });
    }
    for (const action of Object.values({ pause, resume, restore, remove: app.lifecycle.delete })) {
      await assert.rejects(action('missing'), { status: 404 });
    }
  });

  it('migrates a tenant that missed an update while it was off', async () => {
    await app.lifecycle.pause('acme');
    const { assertMigrated } = app.tenancy;
    // A real one, from a tenant that has no database
    const notReady = await assertMigrated({ id: 'x', uid: 'x' } as Tenant).catch((error) => error);
    const migrated: string[] = [];
    const { migrate } = app.provisioner;
    app.provisioner.migrate = async (id) => {
      migrated.push(id);
      await migrate(id);
      app.tenancy.assertMigrated = assertMigrated;
    };
    app.tenancy.assertMigrated = async () => {
      throw notReady;
    };

    assert.equal((await app.lifecycle.resume('acme')).status, 'provisioning');
    await waitFor(async () => (await getAcme()).status === 'ready');
    assert.deepEqual(migrated, ['acme']);
  });
});
