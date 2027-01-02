import assert from 'node:assert/strict';
import fs from 'node:fs';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { setImmediate } from 'node:timers/promises';

import { createApp, hostOf } from '../helpers/app.mts';
import type { App } from '../helpers/app.mts';
import type { Services } from '../../server/src/services/index.ts';

describe('Creating tenants', () => {
  let app: App;

  const input = (id: string, overrides?: object) => ({
    id,
    hostname: hostOf(id),
    connection: app.connectionOf(id),
    ...overrides,
  });
  const create = (...args: Parameters<typeof input>) => app.provisioner.create(input(...args));

  const waitUntilDone = async (id: string) => {
    for (;;) {
      const tenant = await app.provisioner.find(id);
      if (tenant.status !== 'provisioning') return tenant;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };

  const listInterrupted = async () =>
    (await app.provisioner.list()).filter((tenant) => tenant.isInterrupted).map(({ id }) => id);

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
      isInterrupted: false,
      isUpdating: false,
      isUnused: false,
      purgeAt: null,
      configPaths: [],
      disabledPlugins: [],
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
    assert.ok(!exposed.includes(registrationToken!));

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
    await assert.rejects(create('globex', { admin: weak }), (error: any) => {
      assert.equal(error.status, 400);
      assert.ok(!error.message.includes('my-secret-word'));
      return true;
    });
  });

  it('needs an encryption key from the start, and not only once a database is there', async () => {
    for (const key of [undefined, '']) {
      const start = createApp({ config: { 'admin.secrets.encryptionKey': key } });
      await assert.rejects(start, /needs "secrets\.encryptionKey" in config\/admin/);
    }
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
      { connection: { database: 5 } },
      { connection: { database: 'a', password: null } },
      { connection: { database: 'a', port: '/tmp/mysql.sock' } },
      ...[
        'Amazon RDS',
        null,
        { capath: '/etc/ssl' },
        { rejectUnauthorized: 'false' },
        { ca: ['a'] },
        { ca: 'not a certificate' },
        { cert: '-----BEGIN CERTIFICATE-----', key: 'x' },
      ].map((ssl) => ({ connection: { database: 'a', ssl } })),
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

  it('says which field is wrong, so that a form can show it there', async () => {
    const admin = { email: 'ann@acme.test', firstname: 'Ann', lastname: 'Lee' };
    for (const [overrides, field] of [
      [{ id: 'Acme' }, 'id'],
      [{ id: 'control' }, 'id'],
      [{ hostname: 'https://acme.test' }, 'hostname'],
      [{ associatedHostnames: ['a b'] }, 'associatedHostnames'],
      [{ config: [] }, 'config'],
      [{ config: { server: { port: 80 } } }, 'config'],
      [{ admin: { ...admin, email: 'ann' } }, 'admin.email'],
      [{ admin: { ...admin, lastname: ' ' } }, 'admin.lastname'],
      [{ admin: { ...admin, password: 'weak' } }, 'admin.password'],
      // About more than one, or none of them
      [{ other: 1 }, undefined],
    ] as const) {
      const error = await create('acme', overrides).catch((reason) => reason);
      assert.deepEqual([error.status, error.field], [400, field], error.message);
    }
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
    ] as const;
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
    const update = (id: string, changes: unknown) => app.provisioner.update(id, changes);
    const namesOf = ({
      hostname,
      associatedHostnames,
    }: {
      hostname: string;
      associatedHostnames: string[];
    }) => [hostname, associatedHostnames];

    beforeEach(async () => {
      await create('acme', { associatedHostnames: ['app.acme.test'] });
      await create('globex');
      await Promise.all(['acme', 'globex'].map(waitUntilDone));
    });

    it('replaces what is sent, and leaves the rest as it is', async () => {
      const tenant = await update('acme', { hostname: 'CMS.acme.test' });
      assert.deepEqual(namesOf(tenant), ['cms.acme.test', ['app.acme.test']]);
      assert.equal(tenant.status, 'ready');
      assert.equal(app.registry.get('acme')!.hostname, 'cms.acme.test');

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
      const migrated: [string, string][] = [];
      app.provisioner.migrate = async (id) => {
        assert.ok(!running.has(id), `Two jobs for ${id} at the same time`);
        running.add(id);
        await new Promise((resolve) => setTimeout(resolve, 30));
        await migrate(id);
        running.delete(id);
        // What the other process would see
        migrated.push([id, app.registry.get(id)!.hostname]);
      };
      await update('acme', { hostname: 'a.test' });
      await update('acme', { hostname: 'b.test' });
      await update('acme', { hostname: 'c.test' });
      await update('globex', { hostname: 'd.test' });
      assert.equal(await app.request('c.test'), 200);

      while (migrated.length < 3) await new Promise((resolve) => setTimeout(resolve, 5));
      const last = (id: string) => migrated.filter(([name]) => name === id).at(-1)![1];
      assert.equal(last('acme'), 'c.test');
      assert.equal(last('globex'), 'd.test');
      assert.equal((await app.provisioner.find('acme')).status, 'ready');
    });

    it('keeps what others change at the same time', async () => {
      await Promise.all([
        update('acme', { hostname: 'cms.acme.test' }),
        update('acme', { associatedHostnames: ['shop.acme.test'] }),
        update('acme', { config: { custom: { color: 'red' } } }),
        update('acme', { config: { custom: { links: { help: '/faq' } } } }),
      ]);
      const tenant = await app.provisioner.find('acme');
      assert.deepEqual(namesOf(tenant), ['cms.acme.test', ['shop.acme.test']]);
      assert.deepEqual(tenant.configPaths, ['custom.color', 'custom.links.help']);
    });

    describe('when the app fails after a change', () => {
      const reason = /last change was saved, but updating the tenant .* failed: bootstrap failed/;
      let migrate: typeof app.provisioner.migrate;

      const waitUntilUpdated = async (id: string) => {
        for (let tries = 0; tries < 1000; tries += 1) {
          const tenant = await app.provisioner.find(id);
          if (!tenant.isUpdating) return tenant;
          await new Promise((resolve) => setTimeout(resolve, 5));
        }
        throw new Error(`"${id}" is still being updated`);
      };

      beforeEach(async () => {
        await waitUntilUpdated('acme');
        ({ migrate } = app.provisioner);
        app.provisioner.migrate = async () => {
          throw new Error('bootstrap failed');
        };
        const { status, isUpdating, error } = await update('acme', { hostname: 'cms.acme.test' });
        assert.deepEqual([status, isUpdating, error], ['ready', true, null]);
      });

      it('says so, while the tenant keeps running', async () => {
        const tenant = await waitUntilUpdated('acme');
        assert.equal(tenant.status, 'ready');
        assert.match(tenant.error!, reason);
        assert.equal(await app.request('cms.acme.test'), 200);

        const health = app.strapi.service('plugin::strapi-tenanted.health') as any;
        const { problems } = await health.check();
        assert.deepEqual([problems.length, problems[0].id], [1, 'acme']);
      });

      it('does not forget it when the tenant is paused', async () => {
        await waitUntilUpdated('acme');
        assert.match((await app.lifecycle.pause('acme')).error!, reason);
        // It worked before, so it does again
        assert.equal((await app.lifecycle.resume('acme')).status, 'ready');
        assert.match((await waitUntilUpdated('acme')).error!, reason);
        assert.equal(await app.request('cms.acme.test'), 200);
      });

      it('can try again, without taking the tenant offline', async () => {
        await waitUntilUpdated('acme');
        let finish = () => {};
        app.provisioner.migrate = async (id) => {
          await new Promise<void>((resolve) => (finish = resolve));
          await migrate(id);
        };
        const { status, isUpdating } = await app.provisioner.retry('acme');
        assert.deepEqual([status, isUpdating], ['ready', true]);
        assert.equal(await app.request('cms.acme.test'), 200);
        finish();
        assert.equal((await waitUntilUpdated('acme')).error, null);
        // Now there is nothing left to do
        await assert.rejects(app.provisioner.retry('acme'), { status: 409 });
      });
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

  describe('changing the connection', () => {
    const PLUGIN = 'plugin::strapi-tenanted';
    let databases: Services['databases'];

    const update = (id: string, connection: unknown) => app.provisioner.update(id, { connection });
    const rowOf = async (id: string) =>
      (await app.rows('tenant')).find((row) => row.tenantId === id)!;
    const readConnection = async (id: string) =>
      JSON.parse(app.strapi.service('admin::encryption').decrypt((await rowOf(id)).connection));
    const titles = (id: string) =>
      app.tenancy.run(id, async () => (await app.courses().findMany()).map(({ title }) => title));
    const add = (id: string, title: string) =>
      app.tenancy.run(id, () => app.courses().create({ data: { title } }));
    const setRow = (id: string, data: object) =>
      app.tenancy.runInControlDatabase(() =>
        app.strapi.db.query(`${PLUGIN}.tenant`).update({ where: { tenantId: id }, data })
      );
    // Copies the database of a tenant, like someone who moves it to another server
    const copy = (id: string, name: string) => {
      const { filename } = app.connectionOf(name);
      fs.copyFileSync(app.connectionOf(id).filename, filename);
      return { filename };
    };

    beforeEach(async () => {
      databases = app.strapi.service(`${PLUGIN}.databases`) as any;
      for (const id of ['acme', 'globex']) {
        await create(id);
        await waitUntilDone(id);
        // What the other process does when it updates the database
        await app.tenancy.run(id, () => databases.sign(app.registry.get(id)!));
        await add(id, `${id} before`);
      }
    });

    it('moves a paused tenant to a copy of its database', async () => {
      await app.lifecycle.pause('acme');
      const moved = copy('acme', 'moved');
      assert.equal((await update('acme', moved)).status, 'paused');
      assert.equal(await app.request(hostOf('acme')), 503);

      await app.lifecycle.resume('acme');
      assert.equal(await app.request(hostOf('acme')), 200);
      await add('acme', 'acme after');
      assert.deepEqual(await titles('acme'), ['acme before', 'acme after']);
      assert.deepEqual(await titles('globex'), ['globex before']);

      // The old one did not get what was saved later
      await app.lifecycle.pause('acme');
      const kept = copy('acme', 'kept');
      await update('acme', kept);
      assert.deepEqual(await titles('acme'), ['acme before']);
    });

    it('refuses to move a tenant that is running, because something could still be saved', async () => {
      await assert.rejects(update('acme', copy('acme', 'moved')), {
        status: 409,
        message: /Pause "acme" first/,
      });
      assert.deepEqual(await readConnection('acme'), app.connectionOf('acme'));
    });

    it("refuses a database without the tenant's own content", async () => {
      await app.lifecycle.pause('acme');
      await app.migrate('empty');
      for (const connection of [app.connectionOf('empty'), copy('globex', 'copy-of-globex')]) {
        await assert.rejects(update('acme', connection), {
          status: 409,
          message: /doesn't have the content of "acme"/,
        });
      }
      // Someone could have brought a copy of this tenant's database for a new one
      const taken = copy('acme', 'taken');
      app.provisioner.migrate = () => new Promise(() => {});
      await create('initech', { connection: taken });
      await assert.rejects(update('acme', taken), { status: 409, message: /already uses that/ });
      assert.deepEqual(await readConnection('acme'), app.connectionOf('acme'));
    });

    it('does not remove a database that it did not create, or the old one', async () => {
      const dropped: unknown[] = [];
      databases.drop = async (connection): Promise<any> => dropped.push(connection);
      await setRow('acme', { hasDatabase: true });
      await update('acme', { password: 'new' });
      assert.equal((await rowOf('acme')).hasDatabase, true);

      await app.lifecycle.pause('acme');
      await update('acme', copy('acme', 'moved'));
      assert.equal((await rowOf('acme')).hasDatabase, false);
      assert.ok(app.logged.some(({ message }) => /"acme" has another database now/.test(message)));

      await app.lifecycle.delete('acme');
      await setRow('acme', { purgeAt: new Date(0) });
      await app.lifecycle.purgeDue();
      assert.equal(await rowOf('acme'), undefined);
      assert.deepEqual(dropped, []);
    });

    it('lets a new password in while the tenant keeps running', async () => {
      const { migrate } = app.provisioner;
      let migrated = 0;
      app.provisioner.migrate = async (id) => {
        migrated += 1;
        await migrate(id);
      };
      assert.equal((await update('acme', { user: 'ann', password: 'first' })).status, 'ready');
      await update('acme', { password: 'second' });
      const filename = app.connectionOf('acme').filename;
      assert.deepEqual(await readConnection('acme'), {
        filename,
        user: 'ann',
        password: 'second',
      });
      assert.ok(!(await rowOf('acme')).connection.includes('second'));
      assert.equal(await app.request(hostOf('acme')), 200);
      assert.deepEqual(await titles('acme'), ['acme before']);

      // Back to the shared one
      await update('acme', { user: null, password: null });
      assert.deepEqual(await readConnection('acme'), { filename });
      // Nothing in the database is different, so there is no reason to start another Strapi
      assert.equal(migrated, 0);
    });

    it('does not overwrite one that changed while it was checking', async () => {
      const { identify } = databases;
      databases.identify = async (connection) => {
        // Only the first one takes a while
        databases.identify = identify;
        await update('acme', { user: 'ann', password: 'second' });
        return identify(connection);
      };
      await assert.rejects(update('acme', { user: 'bob', password: 'first' }), {
        status: 409,
        message: /changed the connection of "acme" at the same time/,
      });
      const filename = app.connectionOf('acme').filename;
      assert.deepEqual(await readConnection('acme'), { filename, user: 'ann', password: 'second' });
    });

    it('accepts a new password when the old one does not work any more', async () => {
      databases.identify = async ({
        filename,
        password,
      }: {
        filename: string;
        password: string;
      }) => {
        if (password !== 'new') throw new Error('Could not open the database: Access denied');
        return filename;
      };
      await assert.rejects(update('acme', { password: 'typo' }), {
        status: 400,
        message: 'Could not open the database: Access denied',
      });
      assert.deepEqual(await readConnection('acme'), app.connectionOf('acme'));
      assert.equal((await update('acme', { password: 'new' })).status, 'ready');
    });

    it('never sends a password to another server than the one that it is for', async () => {
      const asked: unknown[] = [];
      const message = 'Send "connection.password" too, because this is another server';
      databases.identify = async (connection): Promise<any> => {
        asked.push(connection);
        return connection.filename;
      };
      // The shared one
      const elsewhere = { host: 'db.evil.test' };
      const connection = { ...app.connectionOf('initech'), ...elsewhere };
      await assert.rejects(create('initech', { connection }), { status: 400, message });
      // The tenant's own
      await update('acme', { password: 'secret' });
      asked.length = 0;
      for (const changes of [elsewhere, { port: 3399 }, { ...elsewhere, password: null }]) {
        await assert.rejects(update('acme', changes), { status: 400, message });
      }
      assert.deepEqual(asked, []);

      await update('acme', { ...elsewhere, password: 'for-that-server' });
      // Without its own, it would be the shared one
      await assert.rejects(update('acme', { password: null }), { status: 400, message });
    });

    it('can correct the database of a tenant that never worked', async () => {
      const { identify } = databases;
      databases.identify = async (connection): Promise<any> => {
        if (connection.password === 'typo') throw new Error('Could not open the database: no');
        return identify(connection);
      };
      const connection = { ...app.connectionOf('typo'), password: 'typo' };
      await create('initech', { connection });
      assert.equal((await waitUntilDone('initech')).status, 'failed');

      const used = { ...app.connectionOf('globex'), password: 'right' };
      await assert.rejects(update('initech', used), { status: 409, message: /already uses that/ });
      const right = { ...app.connectionOf('initech'), password: 'right' };
      assert.equal((await update('initech', right)).status, 'failed');
      await app.provisioner.retry('initech');
      assert.equal((await waitUntilDone('initech')).status, 'ready');
    });

    it('does not wait forever for a server that does not answer', async (t) => {
      databases.identify = () => new Promise(() => {});
      t.mock.method(AbortSignal, 'timeout', () =>
        AbortSignal.abort(new DOMException('Too long', 'TimeoutError'))
      );
      await assert.rejects(update('acme', { password: 'new' }), {
        status: 400,
        message: 'The database did not answer in 15 seconds',
      });
    });

    it('refuses what is not valid, or not possible', async () => {
      for (const connection of [
        {},
        null,
        { typeCast: null },
        { ssl: { ca: null } },
        { password: '' },
        { socketPath: '/tmp/mysql.sock' },
      ]) {
        await assert.rejects(
          update('acme', connection),
          { status: 400 },
          JSON.stringify(connection)
        );
      }
      await app.lifecycle.delete('acme');
      await assert.rejects(update('acme', { password: 'new' }), /because it is deleted/);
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
    const limitTo = (ms: number) =>
      (app.settings['plugin::strapi-tenanted'].provisioning.maxMinutes = ms / 60_000);
    const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    it('stops it, so that others get their turn, and it can be tried again', async () => {
      const { migrate } = app.provisioner;
      const signals: Record<string, AbortSignal> = {};
      app.provisioner.migrate = async (id, signal) => {
        signals[id] = signal!;
        return id === 'c' ? migrate(id) : new Promise(() => {});
      };
      // Enough to get as far as the migration, also on a slow machine
      limitTo(1000);
      for (const id of ['a', 'b', 'c']) await create(id);
      while (!signals.a || !signals.b) await later(5);
      // For the one that is still waiting
      limitTo(20_000);

      for (const id of ['a', 'b']) {
        const { status, error } = await waitUntilDone(id);
        assert.equal(status, 'failed');
        assert.match(error!, /took over .* minutes\. It was updating the database/);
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
      const databases = app.strapi.service('plugin::strapi-tenanted.databases') as any;
      app.settings['plugin::strapi-tenanted'].provisioning.connection = {};
      const dropped: unknown[] = [];
      databases.drop = async ({ filename }: { filename: string }) => dropped.push(filename);
      databases.create = async (id: string) => {
        await later(60);
        return app.connectionOf(id);
      };
      let migrated = 0;
      app.provisioner.migrate = async (): Promise<any> => (migrated += 1);
      limitTo(20);
      for (const id of ['a', 'b']) await create(id, { connection: undefined });
      for (const id of ['a', 'b']) {
        assert.match((await waitUntilDone(id)).error!, /It was creating the database/);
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

    const setAge = (seconds: number) =>
      app.tenancy.runInControlDatabase(() =>
        app.strapi.db.query('plugin::strapi-tenanted.tenant').updateMany({
          data: { updatedAt: new Date(Date.now() - seconds * 1000) },
        })
      );
    await setAge(50);
    assert.deepEqual(await listInterrupted(), []);
    await setAge(61);
    assert.deepEqual(await listInterrupted(), ids);
    t.mock.timers.tick(10_000);
    while ((await listInterrupted()).length > 0) await setImmediate();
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
    assert.deepEqual(await listInterrupted(), []);
  });

  describe('with an existing database', () => {
    const inUse = { status: 409, message: 'Something else already uses that database' };
    let databases: Services['databases'];

    // What each address leads to
    const servers: Record<string, string> = { '10.0.0.5': 'one', mysql: 'one', '10.0.0.6': 'two' };
    const at = (id: string, host: string, database = 'strapi') => ({
      connection: { ...app.connectionOf(id), host, database, password: 'secret' },
    });

    beforeEach(() => {
      databases = app.strapi.service('plugin::strapi-tenanted.databases') as any;
      databases.identify = async ({ host, database }: { host: string; database: string }) => {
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
      databases.identify = async ({ database }: { database: string }) => {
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
      app.provisioner.migrate = async (): Promise<any> => (migrated = true);

      await create('globex', at('globex', 'offline'));
      const { status, error } = await waitUntilDone('globex');
      assert.deepEqual([status, error], ['failed', 'Could not open the database: offline']);
      servers.offline = 'one';
      databases.identify = async ({ host, database }: { host: string; database: string }) =>
        `${servers[host]}/${database}`;
      await app.provisioner.retry('globex');
      assert.equal((await waitUntilDone('globex')).error, inUse.message);
      assert.equal(migrated, false);
      delete servers.offline;
    });
  });

  describe('when the control database is down as a tenant is done', () => {
    /** Makes the first attempts to record how it went fail, and counts all of them */
    const failToRecord = (times: number) => {
      const { finish } = app.provisioner;
      const attempts: (string | undefined)[] = [];
      app.provisioner.finish = async (id, data) => {
        attempts.push(data.state);
        if (attempts.length <= times) throw new Error('Connection lost');
        return finish(id, data);
      };
      return attempts;
    };

    it('records that it failed when the database is back, so it can be tried again', async () => {
      const { migrate } = app.provisioner;
      app.provisioner.migrate = async () => {
        throw new Error('Connection lost during the migration');
      };
      const attempts = failToRecord(2);
      await create('acme');
      const { status, error } = await waitUntilDone('acme');
      assert.deepEqual([status, error], ['failed', 'Connection lost during the migration']);
      assert.deepEqual(attempts, ['failed', 'failed', 'failed']);

      app.provisioner.migrate = migrate;
      await app.provisioner.retry('acme');
      assert.equal((await waitUntilDone('acme')).status, 'ready');
    });

    it('does not call a tenant that works failed', async () => {
      const attempts = failToRecord(1);
      await create('acme');
      assert.equal((await waitUntilDone('acme')).status, 'ready');
      assert.deepEqual(attempts, ['ready', 'ready']);
    });

    it('does not keep the server from stopping', async () => {
      const attempts = failToRecord(Infinity);
      await create('acme');
      while (attempts.length === 0) await setImmediate();
      await app.provisioner.stop();

      const { length } = attempts;
      await new Promise((resolve) => setTimeout(resolve, 1200));
      assert.equal(attempts.length, length);
    });
  });

  it('marks unfinished tenants as failed when the server stops, so they can be retried', async () => {
    const running: ((reason: Error) => void)[] = [];
    app.provisioner.migrate = () => new Promise((_resolve, reject) => running.push(reject));
    for (const id of ['a', 'b', 'c']) await create(id);
    while (running.length < 2) await new Promise((resolve) => setTimeout(resolve, 5));

    const stopped = app.provisioner.stop();
    // What happens when their processes are stopped
    for (const reject of running) reject(new Error('Killed'));
    await stopped;

    for (const { status, error } of await app.provisioner.list()) {
      assert.equal(status, 'failed');
      assert.match(error!, /server stopped/);
    }
    assert.equal(running.length, 2);
  });
});
