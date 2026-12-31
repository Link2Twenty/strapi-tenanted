import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, beforeEach, describe, it } from 'node:test';

import { CONTROL_HOST, hostOf, startPlayground } from '../helpers/playground.mts';
import type { Playground } from '../helpers/playground.mts';
import type { AddressInfo } from 'node:net';

// 127.0.0.1 is in the playground's "allowedPrivateHosts". "localhost" is the same server, but isn't
describe('Requests to an address that someone at a tenant chose', () => {
  let app: Playground;
  let server: http.Server;
  let port: number;
  let tenant: { token: string };
  let root: { token: string };
  const received: { path?: string; shared?: unknown }[] = [];

  before(async () => {
    server = http.createServer((req, res) => {
      received.push({ path: req.url, shared: req.headers['x-shared'] });
      if (req.url === '/redirect') {
        res.writeHead(307, { location: `http://localhost:${port}/private` }).end();
      } else {
        res.writeHead(200, { 'content-type': 'text/plain' }).end('content');
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;

    app = await startPlayground();
    app.strapi.get('webhookRunner').config.defaultHeaders = { 'x-shared': 'for our own server' };
    await app.createTenant('acme');
    tenant = await app.loginAsNewAdmin('acme');
    root = await app.loginAsNewAdmin();
  });
  beforeEach(() => received.splice(0));
  after(async () => {
    server?.close();
    await app?.stop();
  });

  const paths = () => received.map(({ path }) => path);
  const triggerWebhook = async (host: string, token: string, url: string) => {
    const body = { name: 'Test', url, headers: {}, events: ['entry.publish'] };
    const created = await app.requestHost(host, '/admin/webhooks', { method: 'POST', token, body });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const path = `/admin/webhooks/${created.json.data.id}/trigger`;
    return (await app.requestHost(host, path, { method: 'POST', token })).json.data;
  };

  it('does not send webhooks to a private address, also not after a redirect', async () => {
    const trigger = (url: string) => triggerWebhook(hostOf('acme'), tenant.token, url);
    // It says the same about both, so that nobody can find out which names there are in the network
    const refused = await trigger(`http://localhost:${port}/private`);
    assert.equal(refused.statusCode, 500);
    assert.match(refused.message, /^Strapi can't reach this address/);
    assert.deepEqual(await trigger('http://nothing.invalid/'), refused);
    assert.deepEqual(received, []);
    assert.equal((await trigger(`http://127.0.0.1:${port}/redirect`)).statusCode, 500);
    assert.deepEqual(paths(), ['/redirect']);

    assert.equal((await trigger(`http://127.0.0.1:${port}/allowed`)).statusCode, 200);
    assert.deepEqual(received.at(-1), { path: '/allowed', shared: undefined });
    assert.ok(app.logged.some(({ message }) => /"localhost" is a private address/.test(message)));
  });

  it('sends the webhooks of the root user anywhere, with the shared headers', async () => {
    const url = `http://localhost:${port}/private`;
    assert.equal((await triggerWebhook(CONTROL_HOST, root.token, url)).statusCode, 200);
    assert.deepEqual(received, [{ path: '/private', shared: 'for our own server' }]);
  });

  it('does not download files from a private address', async () => {
    const { json } = await app.request('acme', '/upload/actions/upload-from-urls', {
      method: 'POST',
      token: tenant.token,
      body: { urls: [`http://0.0.0.0:${port}/private`] },
    });
    assert.match(json, /Strapi can't reach this address/);
    assert.deepEqual(received, []);
  });

  it('does not use a sign-in provider at a private address', async () => {
    const connect = async (host: string) => {
      const url = `http://${host}:${port}/token`;
      const provider = {
        enabled: true,
        oauth: 1,
        key: 'a',
        secret: 'b',
        callback: 'https://a.test',
      };
      const endpoints = { request_url: url, authorize_url: url, access_url: url };
      const saved = await app.request('acme', '/users-permissions/providers', {
        method: 'PUT',
        token: tenant.token,
        body: { providers: { custom: { ...provider, ...endpoints } } },
      });
      assert.equal(saved.status, 200);
      await app.request('acme', '/api/connect/custom');
    };
    await connect('localhost');
    assert.deepEqual(received, []);
    await connect('127.0.0.1');
    assert.deepEqual(paths(), ['/token']);
  });

  it("leaves the app's own requests alone", async () => {
    await app.handleRequest('acme', async () => {
      const { status } = await fetch(`http://localhost:${port}/internal`);
      assert.equal(status, 200);
    });
    assert.deepEqual(paths(), ['/internal']);
  });
});
