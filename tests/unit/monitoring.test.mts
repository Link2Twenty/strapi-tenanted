import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { Writable } from 'node:stream';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { root } from '../../scripts/lib/playground.mts';
import { createApp, hostOf } from '../helpers/app.mts';
import type { App } from '../helpers/app.mts';
import type { Services } from '../../server/src/services/index.ts';

const requireFromStrapi = createRequire(
  createRequire(path.join(root, 'package.json')).resolve('@strapi/strapi/package.json')
);

describe('Logs', () => {
  let app: App;

  beforeEach(async () => {
    app = await createApp();
    app.logged.length = 0;
  });

  afterEach(() => app.stop());

  it('say which tenant they are about', () => {
    app.tenancy.run('acme', () => app.strapi.log.info('Hello'));
    app.tenancy.runInControlDatabase(() => app.strapi.log.info('Hello'));
    app.strapi.log.info('Hello');

    assert.deepEqual(
      app.logged.map(({ tenant, message }) => [tenant, message]),
      [
        ['acme', '[acme] Hello'],
        [undefined, 'Hello'],
        [undefined, 'Hello'],
      ]
    );
  });

  it('keep the stack of an error, without changing the error', () => {
    const error = new Error('Broken');
    app.tenancy.run('acme', () => app.strapi.log.error(error));

    const [entry] = app.logged;
    assert.equal(entry.message, '[acme] Broken');
    assert.equal(error.message, 'Broken');
    assert.ok(entry instanceof Error);
    assert.equal(entry.stack, error.stack);
  });

  it("work with Strapi's own logger", async () => {
    const { createLogger, formats, winston } = requireFromStrapi('@strapi/logger');
    const write = async (format?: unknown) => {
      let output = '';
      const stream = new Writable({
        write(chunk, _encoding, done) {
          output += chunk;
          done();
        },
      });
      const transports = [new winston.transports.Stream({ stream })];
      const other = await createApp({ log: createLogger({ format, transports }) });
      try {
        output = '';
        other.tenancy.run('acme', () => {
          other.strapi.log.info('Hello');
          other.strapi.log.error(new Error('Broken'));
          other.strapi.log.warn('With details', { code: 7 });
        });
        return output;
      } finally {
        await other.stop();
      }
    };

    const pretty = await write(formats.prettyPrint({ colors: false, timestamps: false }));
    assert.match(pretty, /^info: \[acme\] Hello\nerror: \[acme\] Broken\nError: Broken\n {4}at /);

    const lines = (await write(winston.format.json()))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      lines.map(({ tenant, level }) => [tenant, level]),
      [
        ['acme', 'info'],
        ['acme', 'error'],
        ['acme', 'warn'],
      ]
    );
    assert.equal(lines[2].code, 7);
  });
});

describe('Health', () => {
  let app: App;
  let health: Services['health'];

  beforeEach(async () => {
    app = await createApp();
    health = app.strapi.service('plugin::strapi-tenanted.health') as any;
    await Promise.all(['acme', 'globex'].map(app.migrate));
  });

  afterEach(() => app.stop());

  it('says that everything works', async () => {
    assert.deepEqual(await health.check(), { isHealthy: true, tenants: 2, problems: [] });
  });

  it('looks again each time, also at a tenant that worked before', async () => {
    assert.equal(await app.request(hostOf('acme')), 200);
    await app.tenancy.run('acme', () =>
      app.strapi.db.connection('strapi_database_schema').update({ hash: 'old' })
    );

    const { isHealthy, problems } = await health.check();
    assert.equal(isHealthy, false);
    assert.equal(problems.length, 1);
    assert.equal(problems[0].hostname, hostOf('acme'));
    assert.match(problems[0].problem, /Run "strapi-tenanted migrate"/);
  });

  it('finds tenants that failed or that a server stopped working on, but not paused ones', async () => {
    const setRow = (id: string, data: object) =>
      app.tenancy.runInControlDatabase(() =>
        app.strapi.db
          .query('plugin::strapi-tenanted.tenant')
          .updateMany({ where: { tenantId: id }, data })
      );
    await setRow('acme', { state: 'failed', error: 'Access denied' });
    await setRow('globex', {
      state: 'provisioning',
      updatedAt: new Date(Date.now() - 16 * 60_000),
    });
    await app.addTenant('paused', { state: 'paused', connection: { filename: '/nowhere/x.db' } });

    const { problems } = await health.check();
    assert.deepEqual(
      problems.map(({ id, problem }: { id: string; problem: string }) => [id, problem]),
      [
        ['acme', 'Access denied'],
        ['globex', 'A server stopped while it was being set up. Try it again'],
      ]
    );
  });

  it('finds a tenant whose settings can not be read, which does not hide the others', async () => {
    await app.tenancy.runInControlDatabase(() =>
      app.strapi.db
        .query('plugin::strapi-tenanted.tenant')
        .update({ where: { tenantId: 'acme' }, data: { config: 'made with another key' } })
    );
    const listed = await app.provisioner.list();
    assert.deepEqual(
      listed.map(({ id, configPaths }) => [id, configPaths]),
      [
        ['acme', []],
        ['globex', []],
      ]
    );

    const { problems } = await health.check();
    assert.equal(problems.length, 1);
    assert.equal(problems[0].id, 'acme');
    assert.match(problems[0].problem, /settings can't be read. Check "secrets.encryptionKey"/);

    // Otherwise the ones that can't be read would be lost
    await assert.rejects(app.provisioner.update('acme', { config: { custom: { color: 'red' } } }), {
      status: 409,
      message: /The settings of "acme" can't be read/,
    });
  });

  it('does not wait forever for a database that hangs', async (t) => {
    const { checkDatabase } = app.tenancy;
    app.tenancy.checkDatabase = (tenant) =>
      tenant.id === 'acme' ? new Promise(() => {}) : checkDatabase(tenant);
    t.mock.timers.enable({ apis: ['setTimeout'] });

    const check = health.check();
    const tick = setInterval(() => t.mock.timers.tick(1000), 1);
    const { problems } = await check;
    clearInterval(tick);
    assert.deepEqual(problems, [
      {
        id: 'acme',
        hostname: hostOf('acme'),
        problem: 'Its database did not answer in 5 seconds',
      },
    ]);
  });
});
