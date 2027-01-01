import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { createApp, hostOf } from '../helpers/app.mts';
import type { App } from '../helpers/app.mts';

const USERS_SECRET = 'plugin::users-permissions.jwtSecret';
const usersSecret = (jwtSecret: string) => ({ 'plugin::users-permissions': { jwtSecret } });

describe("A tenant's own config", () => {
  let app: App;

  const create = async (id: string, config?: unknown) => {
    const { tenant } = await app.provisioner.create({
      id,
      hostname: hostOf(id),
      connection: app.connectionOf(id),
      config,
    });
    while ((await app.provisioner.find(id)).status === 'provisioning') {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return tenant;
  };
  const readAt = (id: string, name: string | string[], fallback?: unknown) =>
    app.tenancy.run(id, () => app.strapi.config.get<any>(name, fallback));

  beforeEach(async () => {
    app = await createApp({ tenants: [] });
  });

  afterEach(() => app.stop());

  it('goes on top of the shared one, for that tenant only', async () => {
    await create('acme', {
      custom: { links: { help: '/acme-help' }, isNew: true },
      admin: { apiToken: { salt: 'acme-salt' } },
    });
    await create('globex');

    assert.deepEqual(await readAt('acme', 'custom'), {
      color: 'blue',
      links: { help: '/acme-help', terms: '/terms' },
      isNew: true,
    });
    assert.equal(readAt('acme', 'custom.missing', 'fallback'), 'fallback');
    // Strapi reads the object around the salt
    assert.deepEqual(readAt('acme', 'admin').apiToken, { salt: 'acme-salt' });
    assert.equal(readAt('acme', ['admin', 'apiToken', 'salt']), 'acme-salt');
    assert.equal(readAt('acme', 'admin').other, 1);

    const shared = { color: 'blue', links: { help: '/help', terms: '/terms' } };
    assert.deepEqual(readAt('globex', 'custom'), shared);
    assert.deepEqual(app.strapi.config.get('custom'), shared);
  });

  it('is stored encrypted, and only says which settings there are', async () => {
    const tenant = await create('acme', {
      admin: { apiToken: { salt: 'top-secret' } },
      custom: { links: { help: 'top-secret' } },
    });

    assert.deepEqual(tenant.configPaths, ['admin.apiToken.salt', 'custom.links.help']);
    assert.ok(!JSON.stringify(await app.provisioner.list()).includes('top-secret'));
    assert.ok(!JSON.stringify(await app.rows('tenant')).includes('top-secret'));
  });

  it('can be changed bit by bit', async () => {
    await create('acme', { custom: { color: 'red', links: { help: '/acme' } } });

    let tenant = await app.provisioner.update('acme', {
      config: { custom: { links: { help: null, terms: '/acme-terms' } } },
    });
    assert.deepEqual(tenant.configPaths, ['custom.color', 'custom.links.terms']);
    assert.equal(tenant.hostname, hostOf('acme'));
    assert.deepEqual(await readAt('acme', 'custom'), {
      color: 'red',
      links: { help: '/help', terms: '/acme-terms' },
    });

    tenant = await app.provisioner.update('acme', { hostname: 'new.example.test' });
    assert.deepEqual(tenant.configPaths, ['custom.color', 'custom.links.terms']);
    tenant = await app.provisioner.update('acme', { config: { custom: null } });
    assert.deepEqual(tenant.configPaths, []);
    assert.equal((await app.rows('tenant'))[0].config, null);
  });

  it('refuses settings that would have no effect or reach other tenants', async () => {
    const attempts = [
      [[], /must be an object/],
      [{ server: { port: 1 } }, /reads it once/],
      [{ 'plugin::upload': { provider: 'x' } }, /Send "storage"/],
      [{ 'plugin::strapi-tenanted': { maxConnections: 9 } }, /no such section/],
      [{ custmo: { color: 'red' } }, /no such section/],
      [{ 'custom.color': 'red' }, /Unknown field "custom\.color"/],
      [{ custom: { 'links.help': '/' } }, /Unknown field "links\.help" in "config\.custom"/],
      [{ custom: 'red' }, /must be an object/],
      [JSON.parse('{ "custom": { "__proto__": { "isAdmin": true } } }'), /Unknown field/],
      [{ admin: { auth: { secret: 'own' } } }, /can't change "admin\.auth"/],
      [{ 'plugin::email': { provider: '/etc/evil' } }, /name of a package/],
      [{ 'plugin::email': { provider: '../evil' } }, /name of a package/],
    ];
    for (const [config, message] of attempts) {
      const input = {
        id: 'acme',
        hostname: hostOf('acme'),
        connection: app.connectionOf('acme'),
        config,
      };
      await assert.rejects(app.provisioner.create(input), { status: 400, message });
    }
    assert.deepEqual(await app.rows('tenant'), []);
    assert.equal(({} as { isAdmin?: boolean }).isAdmin, undefined);
  });

  describe('with plugins turned off', () => {
    const turnOff = (name: string, settings: unknown = { enabled: false }) =>
      app.provisioner.update('acme', { config: { plugins: { [name]: settings } } });

    beforeEach(async () => {
      await app.stop();
      app = await createApp({ tenants: [], plugins: ['early', 'strapi-tenanted', 'seo', 'email'] });
      await create('acme');
    });

    it('only counts for that tenant, and can be taken back', async () => {
      await create('globex');
      app.settings.enabledPlugins = { seo: {}, email: {} };
      const list = (id: string) => Object.keys(readAt(id, 'enabledPlugins'));

      const off = await turnOff('seo');
      assert.deepEqual(off.configPaths, ['plugins.seo.enabled']);
      assert.deepEqual(off.disabledPlugins, ['seo']);
      assert.deepEqual(await list('acme'), ['email']);
      assert.deepEqual(list('globex'), ['seo', 'email']);
      assert.deepEqual(Object.keys(app.strapi.config.get('enabledPlugins')), ['seo', 'email']);

      assert.deepEqual((await turnOff('seo', null)).configPaths, []);
      assert.deepEqual(list('acme'), ['seo', 'email']);
    });

    it('does not get in the way when the plugin is uninstalled', async () => {
      await turnOff('seo');
      delete (app.strapi.plugins as Record<string, unknown>).seo;

      const config = { custom: { color: 'red' } };
      const changed = await app.provisioner.update('acme', { config });
      assert.deepEqual(changed.configPaths, ['custom.color', 'plugins.seo.enabled']);
      assert.deepEqual((await turnOff('seo', null)).disabledPlugins, []);
    });

    it('offers only the ones that can be', () => {
      const overrides = app.strapi.service('plugin::strapi-tenanted.overrides') as any;
      assert.deepEqual(overrides.listPlugins(), [{ name: 'seo', displayName: 'seo' }]);
    });

    it('refuses what would have no effect, or only half of one', async () => {
      const attempts = [
        ['email', { enabled: false }, /on for every tenant/],
        ['strapi-tenanted', { enabled: false }, /on for every tenant/],
        ['soe', { enabled: false }, /no such plugin/],
        ['toString', { enabled: false }, /no such plugin/],
        ['seo', { enabled: 'no' }, /true or false/],
        ['seo', { enabled: false, config: { a: 1 } }, /Other settings go in "plugin::seo"/],
        ['seo', false, /true or false/],
        ['early', { enabled: false }, /Put strapi-tenanted first/],
      ] as const;
      for (const [name, settings, message] of attempts) {
        await assert.rejects(turnOff(name, settings), { status: 400, message }, name);
      }
      await assert.rejects(app.provisioner.update('acme', { config: { plugins: ['seo'] } }), {
        status: 400,
        message: /must be an object/,
      });
      assert.equal((await app.rows('tenant'))[0].config, null);
    });
  });

  it('refuses settings that would run a program or code on the server', async () => {
    const attempts = [
      ...[
        { sendmail: true },
        { path: '/usr/bin/something' },
        { transport: { args: ['x'] } },
        { url: 'smtp://mail.test/?pool=false&sendmail=true' },
        { url: 'smtp://mail.test/?%73endmail=true' },
        'smtp://mail.test/?path=x',
      ].map((providerOptions) => ({ 'plugin::email': { providerOptions } })),
      ...['<% code %>', '<%- url %>', '<%= url %> <%= run() %>'].map((text) => ({
        admin: { forgotPassword: { emailTemplate: { text } } },
      })),
    ];
    await create('acme');
    for (const config of attempts) {
      const refused = { status: 400, message: /start a program|no other code/ };
      await assert.rejects(app.provisioner.update('acme', { config }), refused);
    }
    assert.equal((await app.rows('tenant'))[0].config, null);

    await app.provisioner.update('acme', {
      config: {
        'plugin::email': { providerOptions: { host: 'mail.test', auth: { user: 'a', pass: '?' } } },
        admin: {
          forgotPassword: { emailTemplate: { text: 'Hi <%= user.firstname %>: <%=url%>' } },
        },
      },
    });
  });

  describe("with the secret of their visitors' tokens", () => {
    it('uses it as it is, also for sessions', async () => {
      app.strapi.sessionManager.defineOrigin('users-permissions', { jwtSecret: 'users-secret' });
      const readSession = (id: string) =>
        app.tenancy.run(id, () => app.origins['users-permissions'].jwtSecret);
      await create('acme', usersSecret('from-their-old-stack'));
      await create('globex');

      assert.equal(readAt('acme', USERS_SECRET), 'from-their-old-stack');
      assert.equal(readSession('acme'), 'from-their-old-stack');
      const own = readAt('globex', USERS_SECRET);
      assert.notEqual(own, 'users-secret');
      assert.equal(readSession('globex'), own);
      // The old way to write it must not lead around this
      assert.equal(readAt('globex', 'plugin.users-permissions.jwtSecret'), own);
    });

    it('refuses one that someone else has, because tokens would work at both', async () => {
      const same = { status: 409, message: /would work at both/ };
      for (const secret of ['users-secret', 'admin-secret']) {
        await assert.rejects(create('acme', usersSecret(secret)), same);
      }
      await create('acme', usersSecret('acme-secret'));
      await assert.rejects(create('globex', usersSecret('acme-secret')), same);
      await create('globex');
      await assert.rejects(
        app.provisioner.update('globex', { config: usersSecret('acme-secret') }),
        same
      );
      // Its own one is not someone else's
      await app.provisioner.update('acme', { config: usersSecret('acme-secret') });
    });
  });

  it('can have an encryption key, which is not used for what the plugin stores', async () => {
    const used: unknown[] = [];
    const encryption = app.strapi.service('admin::encryption');
    const { decrypt } = encryption;
    app.settings['admin.secrets.encryptionKey'] = 'shared-key';
    encryption.decrypt = (value: string) => {
      used.push(app.strapi.config.get('admin.secrets.encryptionKey'));
      return decrypt(value);
    };
    try {
      await create('acme', { admin: { secrets: { encryptionKey: 'acme-key' } } });
      used.length = 0;
      await app.tenancy.run('acme', async () => {
        assert.equal(app.strapi.config.get('admin.secrets.encryptionKey'), 'acme-key');
        await app.courses().count();
        app.strapi.service('admin::encryption').decrypt('encrypted:');
      });
      assert.equal(used.at(-1), 'acme-key');
      assert.deepEqual([...new Set(used.slice(0, -1))], ['shared-key']);
    } finally {
      encryption.decrypt = decrypt;
    }
  });

  it('can have its own email account', async () => {
    const send = (id: string) =>
      app.tenancy.run(id, () => app.strapi.plugin('email').provider.send('Hi'));
    await create('acme', {
      'plugin::email': { provider: 'fake', providerOptions: { user: 'acme' } },
    });
    await create('globex', { custom: { color: 'red' } });

    assert.deepEqual(await send('acme'), {
      email: 'Hi',
      options: { user: 'acme' },
      settings: { from: 'app@example.test' },
    });
    assert.equal(await send('globex'), 'shared provider');
    assert.equal(await app.strapi.plugin('email').provider.send('Hi'), 'shared provider');

    await app.provisioner.update('acme', {
      config: { 'plugin::email': { settings: { from: 'ann@acme.test' } } },
    });
    assert.equal((await send('acme')).settings.from, 'ann@acme.test');
  });
});
