import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, it } from 'node:test';

import { createApp } from '../helpers/app.mts';
import { importSource } from '../helpers/import-source.mts';
import type { AddressInfo, LookupFunction } from 'node:net';

const { isPrivateAddress } = await importSource<
  typeof import('../../server/src/utils/is-private-address.ts')
>('server/src/utils/is-private-address.ts');

describe('Outgoing requests', () => {
  it('knows which addresses are private', () => {
    for (const address of [
      ...['0.0.0.0', '10.1.2.3', '100.64.0.1', '127.0.0.1', '169.254.169.254', '172.16.0.1'],
      ...['172.31.255.255', '192.168.1.1', '224.0.0.1', '255.255.255.255'],
      ...['::', '::1', 'fd00::1', 'fe80::1', 'ff02::1', '::ffff:10.0.0.1', '::FFFF:127.0.0.1'],
      // It is not certain where these go
      ...['', 'website', undefined],
    ]) {
      assert.equal(isPrivateAddress(address), true, address);
    }
    for (const address of [
      '1.1.1.1',
      '172.32.0.1',
      '192.169.0.1',
      '2606:4700::1111',
      '::ffff:1.1.1.1',
    ]) {
      assert.equal(isPrivateAddress(address), false, address);
    }
  });

  it("keeps the shared headers of webhooks out of a tenant's", async () => {
    const app = await createApp();
    try {
      const run = () => app.runner.run({}, 'entry.publish', {});
      assert.deepEqual(await app.tenancy.run('acme', run), {});
      const shared = { authorization: 'shared' };
      assert.deepEqual(await app.tenancy.runInControlDatabase(run), shared);
    } finally {
      await app.stop();
    }
  });

  it('only sends the key for its own requests to this server', async () => {
    const received: any[] = [];
    const server = http.createServer((req, res) => {
      received.push(req.headers['x-strapi-tenant-key']);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const app = await createApp();
    const { port } = server.address() as AddressInfo;
    app.strapi.server.httpServer.address = () => ({ port }) as AddressInfo;
    const send = (host: string, lookup?: LookupFunction) =>
      app.tenancy.run(
        'acme',
        () =>
          new Promise((resolve, reject) => {
            const headers = { host: `127.0.0.1:${port}` };
            const req = http.get({ host, port, headers, lookup, agent: false }, (res) =>
              res.resume().on('end', resolve)
            );
            req.on('error', reject);
          })
      );
    try {
      await send('127.0.0.1');
      // Another server, which gets the same Host header
      await send('elsewhere.test', (_name, options, done) =>
        options.all ? done(null, [{ address: '127.0.0.1', family: 4 }]) : done(null, '127.0.0.1', 4)
      );
      assert.match(received[0], /^[0-9a-f]{64}$/);
      assert.equal(received[1], undefined);

      // Another program on this machine can get to see the key. It is no use for anyone else's content
      for (const id of ['acme', 'globex']) await app.migrate(id);
      const ask = (name: string, value: string) => {
        const headers = { [name]: value, 'x-strapi-tenant-key': received[0] };
        return app.request('127.0.0.1', '/api/courses', undefined, { headers });
      };
      assert.equal(await ask('x-strapi-tenant', 'acme'), 200);
      assert.equal(await ask('x-strapi-tenant', 'globex'), 404);
      assert.equal(await ask('x-strapi-tenant', 'control'), 404);
      assert.equal(await ask('x-strapi-tenant-host', 'globex.example.test'), 404);
    } finally {
      await app.stop();
      server.close();
    }
  });
});

describe("The admin panel's cookies", () => {
  it('can not have a domain, because tenants would get those of others', async () => {
    for (const name of ['admin.auth.domain', 'admin.auth.cookie.domain']) {
      const start = createApp({ config: { [name]: '.example.test' } });
      await assert.rejects(start, /could then use each other's sign-ins/, name);
    }
  });
});
