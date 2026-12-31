import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { createPostgresDatabase, queryPostgres } from '../../scripts/lib/postgres.mjs';
import { hostOf, startPlayground } from '../helpers/playground.mjs';

const COURSE = 'api::course.course';

// The control database is in DATABASE_URL here, which the driver prefers over any other setting

describe('Tenants with a Postgres database of their own', () => {
  let app;
  const connections = {};

  before(async () => {
    app = await startPlayground({ postgres: true });
    for (const id of ['acme', 'globex']) {
      connections[id] = await createPostgresDatabase(app.databaseOf(id));
    }
    await Promise.all(
      Object.entries(connections).map(([id, connection]) => app.createTenant(id, { connection }))
    );
  });

  after(() => app?.stop());

  it('only get their own content while requests overlap', async () => {
    for (const id of ['acme', 'globex']) {
      await app.allowPublic(id, `${COURSE}.find`);
      await app.tenancy.run(id, () =>
        app.strapi.documents(COURSE).create({ data: { title: id }, status: 'published' })
      );
    }
    await Promise.all(
      Array.from({ length: 100 }, async (_, i) => {
        const id = i % 2 ? 'acme' : 'globex';
        const { json } = await app.request(id, '/api/courses');
        assert.deepEqual(
          json.data.map(({ title }) => title),
          [id]
        );
      })
    );

    // In Postgres directly, so a mistake in the plugin can't hide itself
    const titlesIn = async (id) =>
      (await queryPostgres(app.databaseOf(id), 'SELECT DISTINCT title FROM courses')).map(
        ({ title }) => title
      );
    assert.deepEqual(await titlesIn('acme'), ['acme']);
    assert.deepEqual(await titlesIn('globex'), ['globex']);
    assert.deepEqual(await titlesIn('root'), []);
  });

  it("can't use a database that is already used, whatever its address looks like", async () => {
    const { host, port, password } = connections.acme;
    const control = {
      host,
      port,
      database: app.env.DATABASE_NAME,
      user: app.env.DATABASE_USERNAME,
      password: app.env.DATABASE_PASSWORD,
    };
    for (const connection of [connections.acme, control]) {
      for (const address of [host, 'localhost', '::ffff:127.0.0.1']) {
        const { status, json } = await app.postTenant({
          id: 'copy',
          hostname: hostOf('copy'),
          connection: { ...connection, host: address },
        });
        assert.equal(status, 409, `${connection.database} at ${address}`);
        assert.match(json.error.message, /already uses that database/);
        assert.ok(!JSON.stringify(json).includes(password));
      }
    }
  });

  it('can use another schema in the same database', async () => {
    const databases = app.strapi.service('plugin::strapi-tenanted.databases');
    const identify = (schema) => databases.identify({ ...connections.acme, schema });

    assert.equal(await identify('public'), await identify(undefined));
    assert.notEqual(await identify('second'), await identify('public'));
    assert.notEqual(await identify('second'), await identify('third'));
  });
});
