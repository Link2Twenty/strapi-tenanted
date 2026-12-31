import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';

import { createApp } from '../helpers/app.mts';
import type { App } from '../helpers/app.mts';

const titles = (courses: { title: string }[]) => courses.map(({ title }) => title);

/** Where SQLite keeps a database */
type File = { filename: string };

describe('Database', () => {
  let app: App;

  before(async () => {
    app = await createApp();
    await Promise.all(['acme', 'globex'].map(app.migrate));
    await Promise.all(
      ['acme', 'globex'].map((id) =>
        app.tenancy.run(id, async () => {
          const topic = await app.topics().create({ data: { name: `${id} topic` } });
          await app.courses().create({ data: { title: `${id} course`, topics: [topic.id] } });
        })
      )
    );
  });

  after(() => app.stop());

  it("uses the current tenant's database while tenants overlap", async () => {
    await Promise.all(
      Array.from({ length: 500 }, (_, i) => {
        const id = i % 2 ? 'acme' : 'globex';
        return app.tenancy.run(id, async () => {
          const courses = await app.courses().findMany({ populate: { topics: true } });
          assert.deepEqual(titles(courses), [`${id} course`]);
          assert.equal(courses[0].topics[0].name, `${id} topic`);
        });
      })
    );
  });

  it('covers raw queries', async () => {
    const { db } = app.strapi;
    await app.tenancy.run('acme', async () => {
      const expected = ['acme course'];
      assert.deepEqual(titles(await db.connection('courses').select('title')), expected);
      assert.deepEqual(titles(await db.getConnection('courses').select('title')), expected);
      assert.deepEqual(titles(await db.connection.raw('SELECT title FROM courses')), expected);
    });
  });

  it("keeps a transaction in its tenant's database", async () => {
    const create = (title: string, fail?: boolean) =>
      app.strapi.db.transaction(async () => {
        await app.courses().create({ data: { title } });
        if (fail) throw new Error('Rolled back');
      });

    await assert.rejects(
      app.tenancy.run('acme', () => create('Undone', true)),
      /Rolled back/
    );
    await app.tenancy.run('globex', () => create('Kept', false));

    const list = (id: string) =>
      app.tenancy.run(id, async () => titles(await app.courses().findMany()));
    assert.deepEqual(await list('acme'), ['acme course']);
    assert.deepEqual(await list('globex'), ['globex course', 'Kept']);
    await app.tenancy.run('globex', () => app.courses().delete({ where: { title: 'Kept' } }));
  });

  it('refuses to change tenant during a transaction', async () => {
    await app.tenancy.run('acme', () =>
      app.strapi.db.transaction(async () => {
        app.tenancy.run('acme', () => {});
        assert.throws(() => app.tenancy.run('globex', () => {}), /inside a database transaction/);
        assert.throws(
          () => app.tenancy.runInControlDatabase(() => {}),
          /inside a database transaction/
        );
      })
    );
  });

  it('refuses queries outside a tenant once Strapi has started', async () => {
    const refused = { name: 'TenantRequiredError' };
    await assert.rejects(async () => app.courses().findMany(), refused);
    assert.throws(() => app.strapi.db.connection('courses'), refused);
    assert.throws(() => app.strapi.db.connection.raw('SELECT 1'), refused);
  });

  it('uses the control database for work that starts when the server begins to listen', async () => {
    const { httpServer } = app.strapi.server;
    const count = (event: string) =>
      new Promise((resolve, reject) => {
        httpServer.once(event, () => app.courses().count().then(resolve, reject));
        httpServer.emit(event);
      });

    assert.equal(await count('listening'), 0);
    await assert.rejects(count('request'), { name: 'TenantRequiredError' });
  });

  it('can open more connections to the control database from anywhere', async () => {
    const client = app.tenancy.runAsStrapi(() => app.strapi.db.connection.client);
    const open = async () => {
      const connection = await client.acquireRawConnection();
      try {
        await app.strapi.db.dialect.initialize(connection);
      } finally {
        await client.destroyRawConnection(connection);
      }
    };
    await open();

    let late;
    await app.tenancy.run('acme', async () => {
      late = new Promise((resolve) => setTimeout(resolve, 5)).then(open);
    });
    await late;
  });

  describe('settings, for code that connects by itself', () => {
    const read = () => (app.strapi.db.config.connection.connection as File).filename;

    it("are the current tenant's", () => {
      for (const id of ['acme', 'globex']) {
        assert.equal(app.tenancy.run(id, read), app.connectionOf(id).filename);
      }
      assert.equal(app.tenancy.runInControlDatabase(read), app.connectionOf('control').filename);
    });

    it('are refused where a query would be', async () => {
      assert.throws(read, /outside a tenant/);

      let readLater: () => unknown;
      await app.tenancy.run('acme', async () => {
        readLater = AsyncLocalStorage.bind(read);
      });
      assert.throws(readLater!, /is over/);
    });

    it('still say which kind of database it is, anywhere', () => {
      assert.equal(app.strapi.db.config.connection.client, 'sqlite');
    });

    it('are given back when Strapi stops', async () => {
      const other = await createApp();
      const { connection } = other.strapi.db.config;
      await other.stop();
      assert.equal(
        (connection.connection as File).filename,
        other.connectionOf('control').filename
      );
      globalThis.strapi = app.strapi;
    });
  });

  it('refuses an unknown tenant', () => {
    assert.throws(() => app.tenancy.run('initech', () => {}), /no tenant with the id/);
  });

  it('runs a callback for every tenant and reports the ones that failed', async () => {
    const seen: unknown[] = [];
    const promise = app.tenancy.runForEach(({ id }) => {
      seen.push(id);
      if (id === 'acme') throw new Error('Broken');
    });
    await assert.rejects(promise, ({ errors }) => {
      assert.deepEqual(
        errors.map(({ message, cause }: { message: string; cause: Error }) => [
          message,
          cause.message,
        ]),
        [['Failed for tenant "acme"', 'Broken']]
      );
      return true;
    });
    assert.deepEqual(seen, ['acme', 'globex']);
  });
});

describe('Database while Strapi starts', () => {
  it('uses the control database', async () => {
    const app = await createApp({ load: false });
    await app.courses().create({ data: { title: 'Control' } });
    assert.equal(await app.courses().count(), 1);
    await app.stop();
  });

  it("uses the tenant's database for everything with STRAPI_TENANT set", async () => {
    const app = await createApp({ pinned: 'acme' });
    await app.migrate('acme');

    await app.courses().create({ data: { title: 'Acme' } });
    assert.equal(app.tenancy.current()!.id, 'acme');
    assert.equal(
      (app.strapi.db.config.connection.connection as File).filename,
      app.connectionOf('acme').filename
    );
    assert.equal(await app.tenancy.run('acme', () => app.courses().count()), 1);
    assert.throws(() => app.tenancy.run('globex', () => {}), /only works on the tenant "acme"/);
    // The root user can still sign in to it, which needs the control database
    assert.equal(await app.tenancy.runInControlDatabase(() => app.courses().count()), 0);

    assert.equal(await app.request('acme.example.test'), 200);
    assert.equal(await app.request('globex.example.test'), 404);
    assert.equal(await app.request('root.example.test'), 404);
    // A super admin gets every permission that exists
    assert.deepEqual(app.actions, []);
    await app.stop();
  });

  it('uses the control database for everything with STRAPI_TENANT set to "control"', async () => {
    const app = await createApp({ pinned: 'control' });
    await app.courses().create({ data: { title: 'Control' } });

    assert.equal(await app.courses().count(), 1);
    assert.equal(app.tenancy.current(), undefined);
    assert.throws(() => app.tenancy.run('acme', () => {}), /only works on the control database/);
    assert.equal(await app.request('root.example.test'), 200);
    assert.equal(await app.request('acme.example.test'), 404);
    await app.stop();
  });

  it('refuses an unknown STRAPI_TENANT', async () => {
    await assert.rejects(createApp({ pinned: 'initech' }), /no tenant with the id "initech"/);
  });
});

describe('Database of a tenant that gets another connection', () => {
  let app: App;

  beforeEach(async () => {
    app = await createApp({ tenants: ['acme'] });
    await app.migrate('acme');
    await app.migrate('moved');
  });

  afterEach(() => app.stop());

  // Like another server did it, and this one reads the list of tenants again
  const move = async () => {
    const { encrypt } = app.strapi.service('admin::encryption');
    await app.tenancy.runInControlDatabase(() =>
      app.strapi.db.query('plugin::strapi-tenanted.tenant').update({
        where: { tenantId: 'acme' },
        data: { connection: encrypt(JSON.stringify(app.connectionOf('moved'))) },
      })
    );
    await app.registry.refresh();
  };
  const add = (title: string) => app.courses().create({ data: { title } });
  const clientOf = () => app.tenancy.run('acme', () => app.strapi.db.connection.client);

  it('uses that one, and finishes what was going on in the old one', async () => {
    const old = clientOf();
    let releaseIt;
    const isReleased = new Promise((resolve) => (releaseIt = resolve));
    const transaction = app.tenancy.run('acme', () =>
      app.strapi.db.transaction(async () => {
        await add('Started before');
        await isReleased;
        await add('Finished after');
        return app.courses().count();
      })
    );
    while (old.pool.numUsed() === 0) await new Promise((resolve) => setImmediate(resolve));
    // SQLite only has one connection, so this has to wait for the other one
    const waiting = app.tenancy.run('acme', () => app.courses().count());
    while (old.pool.numPendingAcquires() === 0) {
      await new Promise((resolve) => setImmediate(resolve));
    }

    await move();
    assert.notEqual(clientOf(), old);
    await app.tenancy.run('acme', () => add('New'));
    assert.equal(await app.tenancy.run('acme', () => app.courses().count()), 1);

    await new Promise((resolve) => setTimeout(resolve, 1200));
    assert.ok(old.pool, 'It was closed while it was in use');
    releaseIt!();
    assert.equal(await transaction, 2);
    assert.equal(await waiting, 2);
    for (let tries = 0; old.pool; tries += 1) {
      assert.ok(tries < 60, 'It is still open');
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(await app.tenancy.run('acme', () => app.courses().count()), 1);
  });

  it('checks the tables of the new one before it is used', async () => {
    assert.equal(await app.request('acme.example.test'), 200);
    await move();
    await app.tenancy.run('acme', () =>
      app.strapi.db.connection('strapi_database_schema').update({ hash: 'old' })
    );
    assert.equal(await app.request('acme.example.test'), 503);
  });

  it('closes both when Strapi stops', async () => {
    const old = clientOf();
    await move();
    const current = clientOf();
    await app.strapi.db.destroy();
    assert.deepEqual([old.pool, current.pool], [undefined, undefined]);
    app = await createApp({ tenants: [] });
  });

  it('also does so in a process for one tenant', async () => {
    await app.stop();
    app = await createApp({ pinned: 'acme' });
    await app.migrate('acme');
    await app.migrate('moved');
    const old = app.strapi.db.connection.client;
    await move();
    const current = app.strapi.db.connection.client;
    assert.notEqual(current, old);
    // The process keeps the tenant that it started with, which must not bring the old one back
    assert.equal(app.strapi.db.connection.client, current);
    assert.equal(clientOf(), current);
  });
});
