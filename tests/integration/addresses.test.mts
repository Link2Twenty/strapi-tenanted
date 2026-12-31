import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import {
  CONTROL_HOST,
  hostOf,
  INTERNAL_KEY,
  PASSWORD,
  startPlayground,
} from '../helpers/playground.mts';
import type { Playground } from '../helpers/playground.mts';

const API = '/api/strapi-tenanted/tenants';
const USER = 'plugin::users-permissions.user';

// Like app.place.com for the website and cms.place.com for Strapi
describe('Addresses of tenants in the playground', () => {
  let app: Playground;
  const emails: any[] = [];

  const put = (id: string, body: unknown) =>
    app.requestControl(`${API}/${id}`, { method: 'PUT', token: app.apiToken, body });

  /** Asks for an email, and returns the address of the first link in it */
  const getLink = async (tenant: string, path: string, body: unknown) => {
    emails.length = 0;
    const { status } = await app.requestHost(tenant, path, { method: 'POST', body });
    assert.ok(status < 300, `${path} returned ${status}`);
    while (emails.length === 0) await sleep(10);
    const { html, text } = emails[0];
    return new URL((html ?? text).match(/https?:\/\/[^\s"<]+/)[0].replaceAll('&amp;', '&'));
  };

  before(async () => {
    app = await startPlayground();
    // The provider that sends emails, in place of a real one
    app.strapi.plugin('email').provider = { send: async (email: string) => emails.push(email) };

    for (const id of ['acme', 'globex']) {
      const body = { id, hostname: hostOf(id), associatedHostnames: [`app.${id}.test`] };
      assert.equal((await app.postTenant(body)).status, 202);
    }
    await Promise.all(['acme', 'globex'].map(app.waitForTenant));
  });

  after(() => app?.stop());

  it("sends admins to their own tenant's Strapi to reset a password", async () => {
    for (const id of ['acme', 'globex']) {
      const email = await app.createAdmin(id);
      const link = await getLink(hostOf(id), '/admin/forgot-password', { email });
      assert.equal(
        `${link.origin}${link.pathname}`,
        `https://${hostOf(id)}/admin/auth/reset-password`
      );

      // The link has to work as well
      const code = link.searchParams.get('code');
      const { status } = await app.request(id, '/admin/reset-password', {
        method: 'POST',
        body: { resetPasswordToken: code, password: `${PASSWORD}New` },
      });
      assert.equal(status, 200);
    }

    const email = await app.createAdmin();
    const link = await getLink(CONTROL_HOST, '/admin/forgot-password', { email });
    assert.equal(link.origin, `https://${CONTROL_HOST}`);
  });

  it('sends website users to the right website and to the right Strapi', async () => {
    for (const id of ['acme', 'globex']) {
      const email = `learner@${id}.test`;
      const { status, json } = await app.request(id, '/api/auth/local/register', {
        method: 'POST',
        body: { username: id, email, password: PASSWORD },
      });
      assert.equal(status, 200);

      const reset = await getLink(hostOf(id), '/api/auth/forgot-password', { email });
      assert.equal(`${reset.origin}${reset.pathname}`, `https://app.${id}.test/reset-password`);

      await app.tenancy.run(id, () =>
        app.strapi.db
          .query(USER)
          .update({ where: { id: json.user.id }, data: { confirmed: false } })
      );
      const path = '/api/auth/send-email-confirmation';
      const confirm = await getLink(hostOf(id), path, { email });
      assert.equal(
        `${confirm.origin}${confirm.pathname}`,
        `https://${hostOf(id)}/api/auth/email-confirmation`
      );
    }
  });

  it("opens the tenant's own admin panel from its front page", async () => {
    const { status, headers } = await app.request('acme', '/');
    assert.equal(status, 302);
    assert.equal(new URL(headers.location!, `https://${hostOf('acme')}`).host, hostOf('acme'));
  });

  it("only lets the tenant's own website use Strapi from the browser", async () => {
    const getAllowed = async (tenant: string, origin: string) => {
      const { headers } = await app.request(tenant, '/api/courses', { origin });
      return headers['access-control-allow-origin'];
    };
    assert.equal(await getAllowed('acme', 'https://app.acme.test'), 'https://app.acme.test');
    for (const origin of ['https://app.globex.test', 'http://app.acme.test', 'https://evil.test']) {
      assert.ok(!(await getAllowed('acme', origin)), origin);
    }
  });

  it('changes the hostnames of a tenant while it is running', async () => {
    const admin = await app.loginAsNewAdmin('acme');
    const changed = await put('acme', {
      hostname: 'cms.new.test',
      associatedHostnames: ['app.new.test'],
    });
    assert.equal(changed.status, 200);
    assert.equal(changed.json.data.status, 'ready');
    assert.deepEqual(changed.json.data.associatedHostnames, ['app.new.test']);

    const me = { token: admin.token };
    assert.equal((await app.requestHost('cms.new.test', '/admin/users/me', me)).status, 200);
    assert.equal((await app.request('acme', '/admin/users/me', me)).status, 404);

    // Associated hostnames only find the tenant, and don't lead to Strapi
    const findBy = (host: string) =>
      app.requestHost('strapi:1337', '/admin/init', { internal: { host, key: INTERNAL_KEY } });
    assert.equal((await findBy('app.new.test')).status, 200);
    assert.equal((await findBy('app.acme.test')).status, 404);
    assert.equal((await app.requestHost('app.new.test', '/admin/init')).status, 404);

    const link = await getLink('cms.new.test', '/admin/forgot-password', { email: admin.email });
    assert.equal(link.origin, 'https://cms.new.test');

    // The playground's bootstrap keeps the setting for the website up to date, in the background
    const settings = { type: 'plugin', name: 'users-permissions', key: 'advanced' };
    const readPage = () => app.tenancy.run('acme', () => app.strapi.store(settings).get());
    const deadline = Date.now() + 30_000;
    while (!((await readPage()) as any).email_reset_password.includes('app.new.test')) {
      assert.ok(Date.now() < deadline, 'The setting did not change');
      await sleep(100);
    }
    const email = 'learner@acme.test';
    const reset = await getLink('cms.new.test', '/api/auth/forgot-password', { email });
    assert.equal(reset.origin, 'https://app.new.test');
    assert.equal((await app.waitForTenant('acme')).status, 'ready');
  });

  it('only changes hostnames with the right permission, and if they are free', async () => {
    const action = 'plugin::strapi-tenanted.tenants';
    const token = await app.createApiToken(undefined, [`${action}.find`, `${action}.create`]);
    const body = { hostname: 'a.test' };
    const request = { method: 'PUT', body };
    assert.equal((await app.requestControl(`${API}/globex`, { ...request, token })).status, 403);

    // At the same time, for the same hostname
    const results = await Promise.all(['acme', 'globex'].map((id) => put(id, body)));
    assert.deepEqual(results.map(({ status }) => status).sort(), [200, 409]);
    assert.equal((await put('globex', { hostname: CONTROL_HOST })).status, 409);
  });
});
