import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';

import { createApp } from '../helpers/app.mts';
import type { App } from '../helpers/app.mts';

const USERS_SECRET = 'plugin::users-permissions.jwtSecret';

describe('Isolation', () => {
  let app: App;

  before(async () => {
    app = await createApp();
    await Promise.all(['acme', 'globex'].map(app.migrate));
  });

  after(() => app.stop());

  describe('token secrets', () => {
    it('gives each tenant different secrets that stay the same', () => {
      const read = (id: string) =>
        app.tenancy.run(id, () => [
          app.strapi.config.get(USERS_SECRET),
          app.origins.admin.jwtSecret,
        ]);
      const secrets = [...read('acme'), ...read('globex')];

      assert.equal(new Set([...secrets, 'users-secret', 'admin-secret']).size, 6);
      assert.deepEqual([...read('acme'), ...read('globex')], secrets);
    });

    it('signs cookies with different keys for each tenant, and with your own for the control database', () => {
      const { app: koa } = app.strapi.server;
      const read = (id: string) => app.tenancy.run(id, () => koa.keys as string[]);
      const keys = [...read('acme'), ...read('globex')];

      assert.equal(new Set([...keys, 'key-a', 'key-b']).size, 6);
      assert.deepEqual([...read('acme'), ...read('globex')], keys);
      assert.deepEqual(
        app.tenancy.runInControlDatabase(() => koa.keys as string[]),
        ['key-a', 'key-b']
      );
    });

    it('also covers keys that the app sets itself', async () => {
      const other = await createApp();
      const { app: koa } = other.strapi.server;
      koa.keys = ['key-c'];
      const [key] = other.tenancy.run('acme', () => koa.keys as string[]);

      assert.notEqual(key, 'key-c');
      assert.deepEqual(koa.keys, ['key-c']);
      await other.stop();
      globalThis.strapi = app.strapi;
    });

    it('encrypts what is in the database of a new tenant with a key of its own', async () => {
      const secrets = { encryptionKey: 'shared-key', other: 'x' };
      const other = await createApp({
        tenants: ['before'],
        config: { 'admin.secrets': secrets, admin: { url: '/admin', secrets } },
      });
      try {
        for (const id of ['acme', 'globex']) {
          const connection = other.connectionOf(id);
          await other.provisioner.create({ id, hostname: `${id}.test`, connection });
        }
        // Strapi reads the section, and others can read only the key, or everything
        const read = () => {
          const { config } = other.strapi;
          const section = config.get('admin.secrets') as typeof secrets;
          const admin = config.get('admin') as { url: string; secrets: typeof secrets };
          const key = config.get('admin.secrets.encryptionKey') as string;
          assert.deepEqual(section, { encryptionKey: key, other: 'x' });
          assert.deepEqual(admin.secrets, section);
          return key;
        };
        const keys = ['acme', 'globex'].map((id) => other.tenancy.run(id, read));
        assert.equal(new Set([...keys, 'shared-key']).size, 3);
        // Nothing could read what this one has already, and the passwords of all databases have the shared one
        assert.equal(other.tenancy.run('before', read), 'shared-key');
        assert.equal(other.tenancy.runInControlDatabase(read), 'shared-key');
      } finally {
        await other.stop();
        globalThis.strapi = app.strapi;
      }
    });

    it('leaves other settings alone', () => {
      app.tenancy.run('acme', () => {
        assert.equal(app.strapi.config.get('admin.auth.secret'), 'admin-secret');
        assert.equal(app.strapi.config.get('missing', 'fallback'), 'fallback');
        assert.equal(app.origins.admin.algorithm, 'HS256');
      });
    });

    it('refuses key pairs, because every tenant would share them', () => {
      for (const algorithm of ['RS256', 'ES256', 'PS256']) {
        assert.throws(
          () => app.strapi.sessionManager.defineOrigin('users-permissions', { algorithm }),
          /can't tie "users-permissions" tokens to a tenant/
        );
      }
    });
  });

  describe('addresses', () => {
    const read = () =>
      ['server.url', 'server.absoluteUrl', 'admin.url', 'admin.absoluteUrl'].map((name) =>
        app.strapi.config.get(name)
      );

    it("gives each tenant links with their own hostname, and the config's protocol and path", () => {
      for (const id of ['acme', 'globex']) {
        const own = `https://${id}.example.test`;
        assert.deepEqual(app.tenancy.run(id, read), [own, own, `${own}/admin`, `${own}/admin`]);
        assert.deepEqual(
          app.tenancy.run(id, () => app.strapi.config.get('admin')),
          { url: `${own}/admin`, other: 1, absoluteUrl: undefined }
        );
      }
      const root = 'https://root.example.test';
      const expected = [root, root, `${root}/admin`, `${root}/admin`];
      assert.deepEqual(app.tenancy.runInControlDatabase(read), expected);
    });

    it('keeps the port, and leaves addresses alone that are not on the public hostname', async () => {
      const other = await createApp({ serverUrl: 'http://root.example.test:1337/cms' });
      other.settings['admin.absoluteUrl'] = 'https://admin.elsewhere.test/admin';
      other.settings['admin.url'] = '/admin';
      assert.deepEqual(
        other.tenancy.run('acme', () =>
          ['server.url', 'admin.absoluteUrl', 'admin.url'].map((name) =>
            other.strapi.config.get(name)
          )
        ),
        ['http://acme.example.test:1337/cms', 'https://admin.elsewhere.test/admin', '/admin']
      );
      await other.stop();
      globalThis.strapi = app.strapi;
    });
  });

  it('does not allow transfers, because Strapi stops hooks for every tenant during one', async () => {
    const isAllowed = (other: App) =>
      other.strapi.config.get('server.transfer.remote.enabled', true);
    assert.equal(isAllowed(app), false);
    assert.equal(
      app.tenancy.run('acme', () => isAllowed(app)),
      false
    );

    const own = await createApp({ pinned: 'acme' });
    try {
      assert.equal(isAllowed(own), true);
    } finally {
      await own.stop();
      globalThis.strapi = app.strapi;
    }
  });

  describe('rate limits', () => {
    const ctx = (user?: object) => ({ state: { user }, request: { ip: '10.0.0.1' } });
    // The way that Strapi and its rate limiter use the settings
    const getKey = async (limit: any, user?: object) => {
      const options = { prefixKey: 'ann@example.test:/login', ...limit };
      return options.keyGenerator ? options.keyGenerator(ctx(user)) : 'shared';
    };
    const LIMITS = {
      admins: () => app.strapi.config.get<any>('admin.rateLimit'),
      visitors: () => app.strapi.config.get('plugin::users-permissions.ratelimit'),
      emails: () => app.strapi.config.get<any>('plugin::email').ratelimit,
    };

    afterEach(() => {
      delete app.settings['admin.rateLimit'];
    });

    it('counts the attempts at each tenant separately', async () => {
      for (const [name, read] of Object.entries(LIMITS)) {
        const keys = [];
        for (const id of ['acme', 'globex', 'acme']) {
          keys.push(await getKey(app.tenancy.run(id, read)));
        }
        assert.equal(keys[0], keys[2], name);
        assert.notEqual(keys[0], keys[1], name);
        assert.ok(keys[0].endsWith('|ann@example.test:/login|10.0.0.1'), keys[0]);
      }
    });

    it('counts by user instead of address when someone is signed in', async () => {
      const limit = app.tenancy.run('acme', LIMITS.visitors);
      assert.ok((await getKey(limit, { id: 7 })).endsWith('|ann@example.test:/login|7'));
    });

    it("keeps the app's own settings, and its own way to count", async () => {
      app.settings['admin.rateLimit'] = { max: 3, keyGenerator: async () => 'own' };
      const [acme, globex] = ['acme', 'globex'].map((id) => app.tenancy.run(id, LIMITS.admins));
      assert.equal(acme.max, 3);
      assert.match(await getKey(acme), /\|own$/);
      assert.notEqual(await getKey(acme), await getKey(globex));
      assert.equal(
        app.tenancy.run('acme', () => app.strapi.config.get<any>('plugin::email')).provider,
        'shared'
      );
    });

    it('leaves the control hostname alone', () => {
      app.tenancy.runInControlDatabase(() => {
        assert.equal(LIMITS.admins(), undefined);
        assert.equal(LIMITS.emails(), undefined);
      });
    });
  });

  describe("Strapi's custom order of entries", () => {
    const futureFlags = ['unstableCustomOrder'];

    it('stops Strapi from starting, because tenants would share it', async () => {
      await assert.rejects(createApp({ futureFlags }), /unstableCustomOrder/);
      globalThis.strapi = app.strapi;
    });

    it('is fine in a process for one tenant', async () => {
      const own = await createApp({ futureFlags, pinned: 'acme' });
      await own.stop();
      globalThis.strapi = app.strapi;
    });
  });

  describe('cron jobs', () => {
    it('runs jobs from startup for every tenant', async () => {
      const seen: string[] = [];
      const task = (): any => seen.push(app.tenancy.current()!.id);
      app.strapi.cron.add({ named: { task, options: '* * * * *' }, '0 * * * *': task });

      assert.equal(app.jobs.named.options, '* * * * *');
      await app.jobs.named.task();
      await app.jobs['0 * * * *']();
      assert.deepEqual(seen, ['acme', 'globex', 'acme', 'globex']);
    });

    it('looks up the license once on each server, and not for a tenant', async () => {
      const seen: string[] = [];
      const task = async () => {
        await app.strapi.db.query('admin::user').count();
        seen.push(app.tenancy.current()?.id ?? 'control');
      };
      app.strapi.cron.add({ onlineUpdate: { task, options: '0 0 */12 * * *' } });

      // Two servers have the same schedule
      const date = new Date('2030-01-01T12:00:00.000Z');
      await app.jobs.onlineUpdate.task({}, date);
      await app.jobs.onlineUpdate.task({}, date);
      assert.deepEqual(seen, ['control', 'control']);
    });

    it('keeps jobs with the same name at different tenants apart', async () => {
      const seen: string[] = [];
      const add = (id: string) =>
        app.tenancy.run(id, () =>
          app.strapi.cron.add({
            release1: {
              task: (): any => seen.push(app.tenancy.current()!.id),
              options: '* * * * *',
            },
          })
        );
      add('acme');
      add('globex');
      app.tenancy.run('acme', () => app.strapi.cron.remove('release1'));

      assert.equal(app.jobs['acme:release1'], undefined);
      await app.jobs['globex:release1'].task();
      assert.deepEqual(seen, ['globex']);
    });
  });

  describe('webhooks', () => {
    beforeEach(() => {
      app.sent.length = 0;
      app.webhooks.acme = [{ url: 'https://acme.test' }];
      app.webhooks.globex = [{ url: 'https://globex.test' }];
      app.webhooks.control = [{ url: 'https://control.test' }];
    });

    it("only uses the tenant's own webhooks", async () => {
      app.runner.add({ url: 'https://shared.test' });
      await app.tenancy.run('acme', () => app.emit('entry.publish', 1));
      assert.deepEqual(app.sent, [{ url: 'https://acme.test', info: 1 }]);
    });

    it('looks them up outside the transaction that caused the event', async () => {
      await app.tenancy.run('globex', () =>
        app.strapi.db.transaction(() => app.emit('entry.publish', 2))
      );
      assert.deepEqual(app.sent, [{ url: 'https://globex.test', info: 2 }]);
    });

    it('uses those of the control database for events there', async () => {
      await app.tenancy.runInControlDatabase(() => app.emit('entry.publish', 5));
      assert.deepEqual(app.sent, [{ url: 'https://control.test', info: 5 }]);
    });

    it('keeps the release that an entry is published in, so Strapi can leave it out', async () => {
      await app.tenancy.run('acme', () => app.emit('entry.publish', { releaseId: 1 }));
      await app.tenancy.run('acme', () => app.emit('entry.publish', {}));
      assert.deepEqual(app.sent, [{ url: 'https://acme.test', info: {} }]);
    });

    it('ignores events that are not for webhooks or have no database', async () => {
      await app.tenancy.run('acme', () => app.emit('admin.auth.success', 3));
      await app.emit('entry.publish', 4);
      assert.deepEqual(app.sent, []);
    });
  });
});
