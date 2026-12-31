import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { createApp, hostOf } from '../helpers/app.mjs';

describe('Creating tenants', () => {
  let app;

  const input = (id, overrides) => ({
    id,
    hostname: hostOf(id),
    connection: app.connectionOf(id),
    ...overrides,
  });
  const create = (...args) => app.provisioner.create(input(...args));

  const waitUntilDone = async (id) => {
    for (;;) {
      const tenant = await app.provisioner.find(id);
      if (tenant.status !== 'provisioning') return tenant;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };

  beforeEach(async () => {
    app = await createApp({ tenants: [] });
  });

  afterEach(() => app.stop());

  it('sets a tenant up in the background', async () => {
    const { tenant, registrationToken } = await create('acme');
    assert.equal(tenant.status, 'provisioning');
    assert.equal(registrationToken, undefined);
    assert.equal(await app.request(hostOf('acme')), 503);

    const { createdAt, ...ready } = await waitUntilDone('acme');
    assert.ok(createdAt);
    assert.deepEqual(ready, {
      id: 'acme',
      hostname: hostOf('acme'),
      associatedHostnames: [],
      status: 'ready',
      error: null,
      isUnused: false,
      purgeAt: null,
      configPaths: [],
    });
    assert.equal(await app.request(hostOf('acme')), 200);
  });

  it('invites the first admin user in the new tenant', async () => {
    const admin = { email: 'Ann@Example.com', firstname: 'Ann', lastname: 'Lee' };
    const { registrationToken } = await create('acme', { admin });
    await waitUntilDone('acme');

    assert.deepEqual(app.invited, [
      {
        tenant: 'acme',
        ...admin,
        email: 'ann@example.com',
        registrationToken,
        isActive: false,
        roles: [1],
      },
    ]);
  });

  it('stores nothing secret as it is, and forgets the invitation afterwards', async () => {
    const admin = { email: 'ann@example.com', firstname: 'Ann', lastname: 'Lee' };
    const connection = { ...app.connectionOf('acme'), password: 'database-password' };
    const { tenant, registrationToken } = await create('acme', { admin, connection });

    const [during] = await app.rows('tenant');
    const exposed = JSON.stringify([during, tenant]);
    assert.ok(during.admin && during.connection);
    assert.ok(!exposed.includes('database-password'));
    assert.ok(!exposed.includes(registrationToken));

    await waitUntilDone('acme');
    assert.equal((await app.rows('tenant'))[0].admin, null);
  });

  it('never stores the password of the first admin user, and makes no link for them', async () => {
    // Otherwise the tenant could be ready before the test looks at what is stored until then
    app.provisioner.migrate = () => new Promise(() => {});
    const password = ' Password123! ';
    const admin = { email: 'ann@example.com', firstname: 'Ann', lastname: 'Lee', password };
    const { tenant, registrationToken } = await create('acme', { admin });
    assert.equal(registrationToken, undefined);

    const [{ admin: pending }] = await app.rows('tenant');
    const stored = app.strapi.service('admin::encryption').decrypt(pending);
    assert.deepEqual(JSON.parse(stored), {
      email: 'ann@example.com',
      firstname: 'Ann',
      lastname: 'Lee',
      passwordHash: `hash of ${password.length}`,
    });
    assert.ok(!JSON.stringify(tenant).includes('hash of'));

    const weak = { ...admin, password: 'my-secret-word' };
    await assert.rejects(create('globex', { admin: weak }), (error) => {
      assert.equal(error.status, 400);
      assert.ok(!error.message.includes('my-secret-word'));
      return true;
    });
  });

  it('refuses input that is not valid', async () => {
    const admin = { email: 'ann@example.com', firstname: 'Ann', lastname: 'Lee' };
    const refused = [
      ...['', 'Acme', 'a_b', 'a--b', '-a', 'a-', '../a', 'a'.repeat(25), 5, 'control'].map(
        (id) => ({
          id,
        })
      ),
      ...[undefined, '', 'https://a.test', 'a.test:80', '*.test', 1, ['acme.test']].map(
        (hostname) => ({ hostname })
      ),
      { hostnames: ['acme.test'] },
      { associatedHostnames: 'app.test' },
      { associatedHostnames: ['https://app.test'] },
      { connection: {} },
      { connection: 'mysql://root@localhost' },
      { connection: { database: 'a', typeCast: 'x' } },
      { connection: { database: 'a', infileStreamFactory: 'x' } },
      { admin: {} },
      { admin: { ...admin, email: 'ann' } },
      { admin: { ...admin, lastname: ' ' } },
      { admin: { ...admin, roles: [1] } },
      ...[
        '',
        'Short1',
        'lowercase1',
        'UPPERCASE1',
        'NoNumbers',
        `Aa1${'é'.repeat(35)}`,
        1,
        null,
      ].map((password) => ({ admin: { ...admin, password } })),
    ];
    for (const overrides of refused) {
      await assert.rejects(create('acme', overrides), { status: 400 }, JSON.stringify(overrides));
    }
    await assert.rejects(app.provisioner.create(undefined), { status: 400 });
    // The plugin can't create a database without a user that is allowed to
    await assert.rejects(create('acme', { connection: undefined }), { status: 400 });
    assert.deepEqual(await app.rows('tenant'), []);
    assert.deepEqual(await app.rows('hostname'), []);
  });

  it('refuses an id, hostname or database that is taken', async () => {
    await create('acme');
    const taken = [
      ['acme', { hostname: 'other.test', connection: app.connectionOf('other') }],
      ['other', { hostname: 'ACME.example.test' }],
      ['other', { hostname: 'root.example.test' }],
      ['other', { associatedHostnames: ['root.example.test'] }],
      ['other', { associatedHostnames: ['acme.example.test'] }],
      ['other', { connection: app.connectionOf('acme') }],
      ['other', { connection: app.connectionOf('control') }],
    ];
    for (const [id, overrides] of taken) {
      await assert.rejects(create(id, overrides), { status: 409 }, JSON.stringify(overrides));
    }
    assert.equal((await app.rows('tenant')).length, 1);
    assert.equal((await app.rows('hostname')).length, 1);
  });

  it('records why setting a tenant up failed, and can try again', async () => {
    const { migrate } = app.provisioner;
    app.provisioner.migrate = async () => {
      throw new Error('Out of disk space');
    };
    await create('acme');
    const failed = await waitUntilDone('acme');
    assert.equal(failed.status, 'failed');
    assert.equal(failed.error, 'Out of disk space');
    assert.equal(await app.request(hostOf('acme')), 503);

    app.provisioner.migrate = migrate;
    assert.equal((await app.provisioner.retry('acme')).status, 'provisioning');
    const ready = await waitUntilDone('acme');
    assert.equal(ready.status, 'ready');
    assert.equal(ready.error, null);
    assert.equal(await app.request(hostOf('acme')), 200);
  });

  describe('changing hostnames', () => {
    const update = (id, changes) => app.provisioner.update(id, changes);
    const namesOf = ({ hostname, associatedHostnames }) => [hostname, associatedHostnames];

    beforeEach(async () => {
      await create('acme', { associatedHostnames: ['app.acme.test'] });
      await create('globex');
      await Promise.all(['acme', 'globex'].map(waitUntilDone));
    });

    it('replaces what is sent, and leaves the rest as it is', async () => {
      const tenant = await update('acme', { hostname: 'CMS.acme.test' });
      assert.deepEqual(namesOf(tenant), ['cms.acme.test', ['app.acme.test']]);
      assert.equal(tenant.status, 'ready');
      assert.equal(app.registry.get('acme').hostname, 'cms.acme.test');

      // Straight away, and only on the new one
      assert.equal(await app.request('cms.acme.test'), 200);
      assert.equal(await app.request(hostOf('acme')), 404);

      const associatedHostnames = ['z.test', 'a.test', 'Z.test', 'm.test'];
      const listed = await update('acme', { associatedHostnames });
      assert.deepEqual(namesOf(listed), ['cms.acme.test', ['z.test', 'a.test', 'm.test']]);
      const emptied = await update('acme', { associatedHostnames: [] });
      assert.deepEqual(namesOf(emptied), ['cms.acme.test', []]);
      // They are free for someone else now
      await update('globex', { hostname: hostOf('acme'), associatedHostnames: ['z.test'] });
    });

    it('only keeps the hostname once if it is in both places', async () => {
      const promoted = await update('acme', { hostname: 'app.acme.test' });
      assert.deepEqual(namesOf(promoted), ['app.acme.test', []]);
      const both = { hostname: 'a.test', associatedHostnames: ['b.test', 'A.test'] };
      assert.deepEqual(namesOf(await update('acme', both)), ['a.test', ['b.test']]);
    });

    it('runs the bootstrap of the app again, once at a time for each tenant', async () => {
      const { migrate } = app.provisioner;
      const running = new Set();
      const migrated = [];
      app.provisioner.migrate = async (id) => {
        assert.ok(!running.has(id), `Two jobs for ${id} at the same time`);
        running.add(id);
        await new Promise((resolve) => setTimeout(resolve, 30));
        await migrate(id);
        running.delete(id);
        // What the other process would see
        migrated.push([id, app.registry.get(id).hostname]);
      };
      await update('acme', { hostname: 'a.test' });
      await update('acme', { hostname: 'b.test' });
      await update('acme', { hostname: 'c.test' });
      await update('globex', { hostname: 'd.test' });
      assert.equal(await app.request('c.test'), 200);

      while (migrated.length < 3) await new Promise((resolve) => setTimeout(resolve, 5));
      const last = (id) => migrated.filter(([name]) => name === id).at(-1)[1];
      assert.equal(last('acme'), 'c.test');
      assert.equal(last('globex'), 'd.test');
      assert.equal((await app.provisioner.find('acme')).status, 'ready');
    });

    it('changes nothing if something is wrong', async () => {
      const before = await app.rows('hostname');
      for (const [changes, status] of [
        [{}, 400],
        [undefined, 400],
        [{ id: 'other' }, 400],
        [{ hostnames: ['a.test'] }, 400],
        [{ hostname: '' }, 400],
        [{ hostname: 'https://a.test' }, 400],
        [{ hostname: ['a.test'] }, 400],
        [{ hostname: hostOf('globex') }, 409],
        [{ hostname: 'a.test', associatedHostnames: [hostOf('globex')] }, 409],
        [{ associatedHostnames: [hostOf('globex')] }, 409],
        [{ associatedHostnames: ['root.example.test'] }, 409],
      ]) {
        await assert.rejects(update('acme', changes), { status }, JSON.stringify(changes));
      }
      await assert.rejects(update('missing', { hostname: 'a.test' }), { status: 404 });
      await app.lifecycle.delete('acme');
      await assert.rejects(update('acme', { hostname: 'a.test' }), /because it is deleted/);
      assert.deepEqual(await app.rows('hostname'), before);
    });
  });

  it('only retries a tenant that nothing is working on', async () => {
    await assert.rejects(app.provisioner.retry('missing'), { status: 404 });

    await create('acme');
    await assert.rejects(app.provisioner.retry('acme'), /still being set up/);
    await waitUntilDone('acme');
    await assert.rejects(app.provisioner.retry('acme'), /because it is running/);

    // Left behind by a server that crashed
    await app.addTenant('globex', { state: 'provisioning' });
    await app.tenancy.runInControlDatabase(() =>
      app.strapi.db
        .connection('strapi_tenanted_tenants')
        .where({ tenant_id: 'globex' })
        .update({ updated_at: Date.now() - 16 * 60_000 })
    );
    await app.provisioner.retry('globex');
    assert.equal((await waitUntilDone('globex')).status, 'ready');
  });

  it('works on two tenants at a time', async () => {
    const { migrate } = app.provisioner;
    let running = 0;
    let most = 0;
    app.provisioner.migrate = async (id) => {
      running += 1;
      most = Math.max(most, running);
      // Long enough for the others to start, if they were allowed to
      await new Promise((resolve) => setTimeout(resolve, 50));
      await migrate(id);
      running -= 1;
    };
    const ids = ['a', 'b', 'c', 'd', 'e'];
    for (const id of ids) await create(id);
    const tenants = await Promise.all(ids.map(waitUntilDone));
    assert.ok(tenants.every(({ status }) => status === 'ready'));
    assert.equal(most, 2);
  });

  it('waits until Strapi listens before it sets up a tenant that was added while starting', async () => {
    await app.stop();
    app = await createApp({ tenants: [], load: false });
    await create('acme');
    await create('globex');
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok((await app.provisioner.list()).every(({ status }) => status === 'provisioning'));

    app.strapi.isLoaded = true;
    app.strapi.server.httpServer.emit('listening');
    for (const id of ['acme', 'globex']) {
      assert.equal((await waitUntilDone(id)).status, 'ready');
    }
  });

  describe('when setting one up takes too long', () => {
    const limitTo = (ms) =>
      (app.settings['plugin::strapi-tenanted'].provisioning.maxMinutes = ms / 60_000);
    const later = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

    it('stops it, so that others get their turn, and it can be tried again', async () => {
      const { migrate } = app.provisioner;
      const signals = {};
      app.provisioner.migrate = async (id, signal) => {
        signals[id] = signal;
        return id === 'c' ? migrate(id) : new Promise(() => {});
      };
      limitTo(50);
      for (const id of ['a', 'b', 'c']) await create(id);

      for (const id of ['a', 'b']) {
        const { status, error } = await waitUntilDone(id);
        assert.equal(status, 'failed');
        assert.match(error, /took over .* minutes\. It was updating the database/);
        // Which is what ends the process that hangs
        assert.ok(signals[id].aborted);
      }
      assert.equal((await waitUntilDone('c')).status, 'ready');

      app.provisioner.migrate = migrate;
      limitTo(5000);
      await app.provisioner.retry('a');
      assert.equal((await waitUntilDone('a')).status, 'ready');
    });

    it('remembers a database that was created after all, and does nothing else', async () => {
      const databases = app.strapi.service('plugin::strapi-tenanted.databases');
      app.settings['plugin::strapi-tenanted'].provisioning.connection = {};
      const dropped = [];
      databases.drop = async ({ filename }) => dropped.push(filename);
      databases.create = async (id) => {
        await later(60);
        return app.connectionOf(id);
      };
      let migrated = 0;
      app.provisioner.migrate = async () => (migrated += 1);
      limitTo(20);
      for (const id of ['a', 'b']) await create(id, { connection: undefined });
      for (const id of ['a', 'b']) {
        assert.match((await waitUntilDone(id)).error, /It was creating the database/);
      }
      // It has never worked, so this removes it straight away
      await app.lifecycle.delete('b');
      await later(80);

      const [row, ...others] = await app.rows('tenant');
      assert.deepEqual(others, []);
      assert.equal(row.hasDatabase, true);
      assert.ok(row.connection);
      assert.deepEqual([row.hasStorage, migrated], [false, 0]);
      // Nobody would ever remove this one otherwise
      assert.deepEqual(dropped, [app.connectionOf('b').filename]);
    });
  });

  it('tells other servers that a tenant is still being set up, however long that takes', async (t) => {
    await app.stop();
    t.mock.timers.enable({ apis: ['setInterval'] });
    app = await createApp({ tenants: [] });
    app.provisioner.migrate = () => new Promise(() => {});
    // The last one is waiting for its turn
    const ids = ['a', 'b', 'c'];
    for (const id of ids) await create(id);

    const setAge = (minutes) =>
      app.tenancy.runInControlDatabase(() =>
        app.strapi.db.query('plugin::strapi-tenanted.tenant').updateMany({
          data: { updatedAt: new Date(Date.now() - minutes * 60_000) },
        })
      );
    await setAge(16);
    assert.deepEqual(await app.provisioner.listAbandoned(), ids);
    t.mock.timers.tick(60_000);
    while ((await app.provisioner.listAbandoned()).length > 0) await setImmediate();
    await assert.rejects(app.provisioner.retry('a'), { status: 409 });
  });

  it('starts counting again when a tenant is retried', async () => {
    await create('acme');
    await waitUntilDone('acme');
    await app.tenancy.runInControlDatabase(() =>
      app.strapi.db.query('plugin::strapi-tenanted.tenant').updateMany({
        data: { state: 'failed', updatedAt: new Date(0) },
      })
    );
    app.provisioner.migrate = () => new Promise(() => {});
    await app.provisioner.retry('acme');
    assert.deepEqual(await app.provisioner.listAbandoned(), []);
  });

  describe('with an existing database', () => {
    const inUse = { status: 409, message: 'Something else already uses that database' };
    let databases;

    // What each address leads to
    const servers = { '10.0.0.5': 'one', mysql: 'one', '10.0.0.6': 'two' };
    const at = (id, host, database = 'strapi') => ({
      connection: { ...app.connectionOf(id), host, database },
    });

    beforeEach(() => {
      databases = app.strapi.service('plugin::strapi-tenanted.databases');
      databases.identify = async ({ host, database }) => {
        if (host === 'offline') throw new Error('Could not open the database: offline');
        return `${servers[host]}/${database}`;
      };
    });

    it('refuses one that another tenant reaches by another address', async () => {
      await create('acme', at('acme', 'mysql'));
      await assert.rejects(create('globex', at('globex', '10.0.0.5')), inUse);
      await create('globex', at('globex', '10.0.0.6'));
      await create('initech', at('initech', '10.0.0.5', 'other'));
    });

    it('only asks the servers where it could be', async () => {
      await create('acme', at('acme', 'mysql', 'acme'));
      const asked = new Set();
      databases.identify = async ({ database }) => {
        asked.add(database ?? 'control');
        return String(database);
      };
      await create('globex', at('globex', '10.0.0.5', 'globex'));
      await waitUntilDone('globex');
      assert.deepEqual([...asked].sort(), ['control', 'globex']);
    });

    it('refuses one that leads to the control database, whatever it is called', async () => {
      databases.identify = async () => 'control';
      await assert.rejects(create('acme', at('acme', '10.0.0.5', 'acme')), inUse);
    });

    it('looks again before it changes one that could not be reached at first', async () => {
      await create('acme', at('acme', 'mysql'));
      await waitUntilDone('acme');
      let migrated = false;
      app.provisioner.migrate = async () => (migrated = true);

      await create('globex', at('globex', 'offline'));
      const { status, error } = await waitUntilDone('globex');
      assert.deepEqual([status, error], ['failed', 'Could not open the database: offline']);
      servers.offline = 'one';
      databases.identify = async ({ host, database }) => `${servers[host]}/${database}`;
      await app.provisioner.retry('globex');
      assert.equal((await waitUntilDone('globex')).error, inUse.message);
      assert.equal(migrated, false);
      delete servers.offline;
    });
  });

  it('marks unfinished tenants as failed when the server stops, so they can be retried', async () => {
    const running = [];
    app.provisioner.migrate = () => new Promise((_resolve, reject) => running.push(reject));
    for (const id of ['a', 'b', 'c']) await create(id);
    while (running.length < 2) await new Promise((resolve) => setTimeout(resolve, 5));

    const stopped = app.provisioner.stop();
    // What happens when their processes are stopped
    for (const reject of running) reject(new Error('Killed'));
    await stopped;

    for (const { status, error } of await app.provisioner.list()) {
      assert.equal(status, 'failed');
      assert.match(error, /server stopped/);
    }
    assert.equal(running.length, 2);
  });
});
