import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { createApp } from '../helpers/app.mts';
import type { App, FakeContext } from '../helpers/app.mts';

type Headers = Record<string, string | undefined>;

describe('Requests', () => {
  let app: App;

  before(async () => {
    app = await createApp();
    await app.migrate('acme');
  });

  after(() => app.stop());

  it('runs as the tenant that owns the hostname', async () => {
    for (const hostname of ['acme.example.test', 'ACME.Example.Test', 'acme.example.test.']) {
      let tenant;
      const status = await app.request(hostname, '/api/courses', async () => {
        tenant = app.tenancy.current();
      });
      assert.equal(status, 200);
      assert.equal(tenant!.id, 'acme');
    }
  });

  it('stops requests for an unknown hostname', async () => {
    const next = () => assert.fail('The request was not stopped');
    for (const hostname of ['', '127.0.0.1', 'example.test', 'x.acme.example.test', 'acme']) {
      assert.equal(await app.request(hostname, '/api/courses', next), 404, hostname);
    }
  });

  it('says which hostname to use instead, but only during development', async () => {
    const { NODE_ENV } = process.env;
    const hints = () => app.logged.filter(({ message }) => message.includes('gets a 404'));
    try {
      process.env.NODE_ENV = 'production';
      await app.request('localhost');
      assert.deepEqual(hints(), []);

      process.env.NODE_ENV = 'development';
      for (let times = 0; times < 2; times += 1) await app.request('localhost');
      assert.equal(hints().length, 1);
      assert.match(hints()[0].message, /"localhost" doesn't .* signs in at "root\.example\.test"/);

      for (let i = 0; i < 20; i += 1) await app.request(`host-${i}.test`);
      assert.equal(hints().length, 10);
    } finally {
      if (NODE_ENV === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = NODE_ENV;
    }
  });

  it('answers health checks on any hostname, without a tenant', async () => {
    let reached = false;
    await app.request('10.0.0.1', '/_health', async () => {
      reached = true;
      assert.equal(app.tenancy.current(), undefined);
    });
    assert.ok(reached);
  });

  it('answers the paths from the config on any hostname, but never with a database', async () => {
    const other = await createApp({ pathsWithoutTenant: ['/health'] });
    try {
      for (const hostname of ['10.0.0.1', 'acme.example.test', 'root.example.test']) {
        let reached = false;
        await other.request(hostname, '/health', async () => {
          reached = true;
          assert.equal(other.tenancy.current(), undefined);
          assert.equal(other.tenancy.isControl(), false);
          await assert.rejects(async () => other.courses().count(), {
            name: 'TenantRequiredError',
          });
        });
        assert.ok(reached, hostname);
      }
      for (const path of ['/health/more', '/healthy', '/api/courses']) {
        const next = () => assert.fail('The request was not stopped');
        assert.equal(await other.request('10.0.0.1', path, next), 404, path);
      }
    } finally {
      await other.stop();
      globalThis.strapi = app.strapi;
    }
  });

  it('stops requests for a tenant until its tables match the app', async () => {
    const next = () => assert.fail('The request was not stopped');
    assert.equal(await app.request('globex.example.test', '/api/courses', next), 503);

    await app.migrate('globex');
    assert.equal(await app.request('globex.example.test'), 200);
  });

  it('runs requests to a control hostname in the control database', async () => {
    let isControl;
    const status = await app.request('ROOT.example.test', '/admin', async () => {
      isControl = app.tenancy.isControl();
      assert.equal(app.tenancy.current(), undefined);
      assert.equal(await app.courses().count(), 0);
    });
    assert.equal(status, 200);
    assert.ok(isControl);

    await app.request('acme.example.test', '/admin', async () => {
      assert.equal(app.tenancy.isControl(), false);
    });
    assert.equal(app.tenancy.isControl(), false);
  });
});

describe('Requests from inside the network', () => {
  const internalKey = 'a-key-that-only-other-servers-know';
  const withKey = (headers: Headers) => ({
    'x-strapi-tenant-key': internalKey,
    ...headers,
  });
  let app: App;

  // Sends a request to the name of a container, and returns the status and who it ran as
  const send = async (headers: Headers, hostname = 'strapi') => {
    const ctx: FakeContext = {};
    let ranAs;
    const next = async () => {
      ranAs = app.tenancy.isControl() ? 'control' : app.tenancy.current()!.id;
    };
    const status = await app.request(hostname, '/api/courses', next, { headers, ctx });
    return { status, ranAs, ctx };
  };

  before(async () => {
    app = await createApp({ internalKey });
    await app.migrate('acme');
    await app.migrate('globex');
  });

  after(() => app.stop());

  it('finds the tenant by its id, or by the hostname that a visitor used', async () => {
    for (const headers of [
      { 'x-strapi-tenant': 'acme' },
      { 'x-strapi-tenant-host': 'acme.example.test' },
      { 'x-strapi-tenant-host': 'ACME.example.test:3000' },
    ]) {
      const { status, ranAs, ctx } = await send(withKey(headers));
      assert.equal(status, 200);
      assert.equal(ranAs, 'acme');
      // The URL is the same for every tenant, so caches have to know what makes them different
      assert.match(ctx.sent!.Vary, /x-strapi-tenant, x-strapi-tenant-host/);
      assert.equal(ctx.req.headers['x-strapi-tenant-key'], undefined);
    }
  });

  it('only uses associated hostnames to look a tenant up, and does not answer on them', async () => {
    await app.addTenant('hooli', { associated: ['app.hooli.test', 'www.hooli.test'] });
    await app.migrate('hooli');
    await app.registry.refresh();

    for (const host of ['app.hooli.test', 'www.hooli.test']) {
      const headers = withKey({ 'x-strapi-tenant-host': host });
      assert.equal((await send(headers)).ranAs, 'hooli');
      assert.equal(await app.request(host), 404);
    }
    assert.equal(await app.request('hooli.example.test'), 200);
  });

  it('says that a tenant is unknown, paused or deleted like it does on a hostname', async () => {
    assert.equal((await send(withKey({ 'x-strapi-tenant': 'initech' }))).status, 404);
    assert.equal((await send({})).status, 404);
    await app.lifecycle.pause('globex');
    assert.equal((await send(withKey({ 'x-strapi-tenant': 'globex' }))).status, 503);
    await app.lifecycle.delete('globex');
    assert.equal((await send(withKey({ 'x-strapi-tenant': 'globex' }))).status, 404);
    await app.lifecycle.restore('globex');
    await app.lifecycle.resume('globex');
  });

  it('refuses to guess when the key is wrong, even on a hostname that has a tenant', async () => {
    for (const headers of [
      { 'x-strapi-tenant': 'acme' },
      { 'x-strapi-tenant': 'acme', 'x-strapi-tenant-key': '' },
      { 'x-strapi-tenant': 'acme', 'x-strapi-tenant-key': `${internalKey} ` },
      { 'x-strapi-tenant': 'control', 'x-strapi-tenant-key': 'wrong' },
      { 'x-strapi-tenant-host': 'acme.example.test' },
    ]) {
      for (const hostname of ['strapi', 'globex.example.test', 'root.example.test']) {
        const { status, ranAs, ctx } = await send(headers, hostname);
        assert.equal(status, 403);
        assert.equal(ranAs, undefined);
        assert.equal(ctx.sent!['Cache-Control'], 'no-store');
      }
    }
    const both = { 'x-strapi-tenant': 'acme', 'x-strapi-tenant-host': 'globex.example.test' };
    assert.equal((await send(withKey(both))).status, 400);
  });

  it('only gives the control database to someone who asks for it by id', async () => {
    assert.equal((await send(withKey({ 'x-strapi-tenant': 'control' }))).ranAs, 'control');
    // A visitor decides what is in here, by sending any Host they like to the website
    for (const host of ['control', 'root.example.test', 'ROOT.example.test:443', '']) {
      const { status, ranAs } = await send(withKey({ 'x-strapi-tenant-host': host }));
      assert.equal(status, 404, host);
      assert.equal(ranAs, undefined);
    }
  });

  it('ignores the headers without a key in the config', async () => {
    const other = await createApp();
    await other.migrate('acme');
    const headers = { 'x-strapi-tenant': 'globex', 'x-strapi-tenant-key': 'undefined' };
    const next = async () => assert.equal(other.tenancy.current()!.id, 'acme');
    const request = (hostname: string) => other.request(hostname, '/', next, { headers });
    assert.equal(await request('acme.example.test'), 200);
    assert.equal(await request('strapi'), 404);
    await other.stop();
  });

  it('only finds the tenant that STRAPI_TENANT limits the process to', async () => {
    const pinned = await createApp({ internalKey, pinned: 'acme' });
    await pinned.migrate('acme');
    const request = (id: string) =>
      pinned.request('strapi', '/', undefined, { headers: withKey({ 'x-strapi-tenant': id }) });
    assert.equal(await request('acme'), 200);
    assert.equal(await request('globex'), 404);
    assert.equal(await request('control'), 404);
    await pinned.stop();
  });

  it('needs to know the public address, for links', async () => {
    for (const serverUrl of [undefined, '', '/strapi']) {
      await assert.rejects(createApp({ internalKey, serverUrl: serverUrl ?? '' }), /needs "url"/);
    }
  });
});
