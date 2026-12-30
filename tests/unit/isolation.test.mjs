import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';

import { createApp } from '../helpers/app.mjs';

const USERS_SECRET = 'plugin::users-permissions.jwtSecret';

describe('Isolation', () => {
  let app;

  before(async () => {
    app = await createApp();
    await Promise.all(['acme', 'globex'].map(app.migrate));
  });

  after(() => app.stop());

  describe('token secrets', () => {
    it('gives each tenant different secrets that stay the same', () => {
      const read = (id) =>
        app.tenancy.run(id, () => [
          app.strapi.config.get(USERS_SECRET),
          app.origins.admin.jwtSecret,
        ]);
      const secrets = [...read('acme'), ...read('globex')];

      assert.equal(new Set([...secrets, 'users-secret', 'admin-secret']).size, 6);
      assert.deepEqual([...read('acme'), ...read('globex')], secrets);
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
    const isAllowed = (other) => other.strapi.config.get('server.transfer.remote.enabled', true);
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

  describe('cron jobs', () => {
    it('runs jobs from startup for every tenant', async () => {
      const seen = [];
      const task = () => seen.push(app.tenancy.current().id);
      app.strapi.cron.add({ named: { task, options: '* * * * *' }, '0 * * * *': task });

      assert.equal(app.jobs.named.options, '* * * * *');
      await app.jobs.named.task();
      await app.jobs['0 * * * *']();
      assert.deepEqual(seen, ['acme', 'globex', 'acme', 'globex']);
    });

    it('keeps jobs with the same name at different tenants apart', async () => {
      const seen = [];
      const add = (id) =>
        app.tenancy.run(id, () =>
          app.strapi.cron.add({
            release1: { task: () => seen.push(app.tenancy.current().id), options: '* * * * *' },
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

    it('ignores events that are not for webhooks or not from a tenant', async () => {
      await app.tenancy.run('acme', () => app.emit('admin.auth.success', 3));
      await app.emit('entry.publish', 4);
      assert.deepEqual(app.sent, []);
    });
  });
});
