import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import {
  connectPostgres,
  createPostgresDatabase,
  queryPostgres,
} from '../../scripts/lib/postgres.mts';
import { hostOf, startPlayground } from '../helpers/playground.mts';
import type { Playground } from '../helpers/playground.mts';

const COURSE = 'api::course.course';

// Two who bring a database, and two who get one
const BROUGHT = ['acme', 'globex'];
const CREATED = ['hooli', 'initech'];
const TENANTS = [...BROUGHT, ...CREATED];

// The control database is in DATABASE_URL here, which the driver prefers over any other setting
describe('Tenants in Postgres', () => {
  let app: Playground;
  const connections: Record<string, Awaited<ReturnType<typeof createPostgresDatabase>>> = {};

  // In Postgres directly, so a mistake in the plugin can't hide itself
  const query = (id: string, sql: string) => queryPostgres(sql, { database: app.databaseOf(id) });
  const exists = async (id: string) => {
    const [row] = await queryPostgres(
      `SELECT EXISTS (SELECT FROM pg_database WHERE datname = '${app.databaseOf(id)}') AS database,
        EXISTS (SELECT FROM pg_roles WHERE rolname = '${app.databaseOf(id)}') AS user`
    );
    return row;
  };

  const readConnection = async (id: string) => {
    const [row] = await app.tenancy.runInControlDatabase(() =>
      app.strapi.db.connection('strapi_tenanted_tenants').where({ tenant_id: id })
    );
    return JSON.parse(app.strapi.service('admin::encryption').decrypt(row.connection));
  };

  before(async () => {
    app = await startPlayground({ postgres: true });
    for (const id of BROUGHT) {
      connections[id] = await createPostgresDatabase(app.databaseOf(id));
    }
    await Promise.all(TENANTS.map((id) => app.createTenant(id, { connection: connections[id] })));
  });

  after(() => app?.stop());

  it('only get their own content while requests overlap', async () => {
    for (const id of TENANTS) {
      await app.allowPublic(id, `${COURSE}.find`);
      await app.tenancy.run(id, () =>
        app.strapi.documents(COURSE).create({ data: { title: id }, status: 'published' })
      );
    }
    await Promise.all(
      Array.from({ length: 200 }, async (_, i) => {
        const id = TENANTS[i % TENANTS.length];
        const { json } = await app.request(id, '/api/courses');
        assert.deepEqual(
          json.data.map(({ title }: { title: string }) => title),
          [id]
        );
      })
    );

    for (const id of [...TENANTS, 'root']) {
      const titles = await query(id, 'SELECT DISTINCT title FROM courses');
      assert.deepEqual(titles, id === 'root' ? [] : [{ title: id }], id);
    }
  });

  it('have a user that can only open their own database', async () => {
    for (const id of CREATED) {
      const connection = await readConnection(id);
      assert.deepEqual(await queryPostgres('SELECT DISTINCT title FROM courses', connection), [
        { title: id },
      ]);
      for (const other of [...TENANTS, 'root'].filter((name) => name !== id)) {
        await assert.rejects(
          queryPostgres('SELECT 1', { ...connection, database: app.databaseOf(other) }),
          /permission denied for database/,
          `${id} can open ${other}`
        );
      }
    }
  });

  it('have settings for code that connects by itself, without the shared connection string', async () => {
    for (const id of CREATED) {
      const settings = app.tenancy.run(id, () => {
        const { connectionString, host, port, database, user, password } = app.strapi.db.config
          .connection.connection as Record<string, unknown>;
        assert.equal(connectionString, undefined);
        return { host, port, database, user, password };
      });
      assert.deepEqual(await queryPostgres('SELECT DISTINCT title FROM courses', settings), [
        { title: id },
      ]);
    }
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
    const created = { host, port, ...(await readConnection('hooli')), schema: undefined };
    for (const connection of [connections.acme, control, created]) {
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
    const identify = (schema?: string) => databases.identify({ ...connections.acme, schema });

    assert.equal(await identify('public'), await identify(undefined));
    assert.notEqual(await identify('second'), await identify('public'));
    assert.notEqual(await identify('second'), await identify('third'));
  });

  it('keep everything that is changed at the same time', async () => {
    const update = (id: string, body: unknown) =>
      app.requestControl(`/api/strapi-tenanted/tenants/${id}`, {
        method: 'PUT',
        token: app.apiToken,
        body,
      });
    // Several times, because they have to overlap in the database as well
    for (const round of ['a', 'b', 'c', 'd', 'e']) {
      const replyTo = `${round}@initech.test`;
      const answers = await Promise.all([
        update('initech', { associatedHostnames: [`${round}.initech.test`] }),
        update('initech', {
          config: { 'plugin::email': { settings: { defaultReplyTo: replyTo } } },
        }),
        update('initech', { config: { admin: { apiToken: { salt: round } } } }),
      ]);
      assert.deepEqual(
        answers.map(({ status }) => status),
        [200, 200, 200]
      );
      const saved = app.tenancy.run('initech', () => [
        app.tenancy.current()!.associatedHostnames,
        app.strapi.config.get('plugin::email.settings.defaultReplyTo'),
        app.strapi.config.get('admin.apiToken.salt'),
      ]);
      assert.deepEqual(saved, [[`${round}.initech.test`], replyTo, round]);
    }
    const shared = { 'plugin::email': null, admin: null };
    assert.equal(
      (await update('initech', { associatedHostnames: [], config: shared })).status,
      200
    );
  });

  it('can get a new password, and move to a copy of their database', async () => {
    const id = 'hooli';
    const put = (connection: unknown) =>
      app.requestControl(`/api/strapi-tenanted/tenants/${id}`, {
        method: 'PUT',
        token: app.apiToken,
        body: { connection },
      });
    const old = app.databaseOf(id);
    const copy = app.databaseOf('copy');

    // The one that the plugin knows doesn't work any more from here on
    await queryPostgres(`ALTER ROLE "${old}" PASSWORD 'new-password'`);
    const changed = await put({ password: 'new-password' });
    assert.equal(changed.status, 200, JSON.stringify(changed.json));
    assert.equal((await app.request(id, '/api/courses')).status, 200);

    await queryPostgres(`CREATE DATABASE "${copy}" OWNER "${old}"`);
    assert.equal((await put({ database: copy })).status, 409);
    await app.change(id, 'pause');
    const empty = await put({ database: copy });
    assert.match(empty.json.error.message, /doesn't have the content of "hooli"/);

    await queryPostgres(`DROP DATABASE "${copy}"`);
    // Postgres only makes a copy when nobody is connected
    await queryPostgres(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${old}'`
    );
    await queryPostgres(`CREATE DATABASE "${copy}" OWNER "${old}" TEMPLATE "${old}"`);
    const moved = await put({ database: copy });
    assert.equal(moved.status, 200, JSON.stringify(moved.json));
    assert.equal((await app.change(id, 'resume')).json.data.status, 'ready');

    await app.tenancy.run(id, () =>
      app.strapi.documents(COURSE).create({ data: { title: 'moved' }, status: 'published' })
    );
    const sql = 'SELECT DISTINCT title FROM courses ORDER BY title';
    assert.deepEqual(await query('copy', sql), [{ title: id }, { title: 'moved' }]);
    assert.deepEqual(await query(id, sql), [{ title: id }]);
  });

  it('do not take over a database or a user that was left behind, and can try again', async () => {
    const name = `"${app.databaseOf('left')}"`;
    await queryPostgres(`CREATE DATABASE ${name}`);
    await query('left', 'CREATE TABLE kept (id int)');

    await app.postTenant({ id: 'left', hostname: hostOf('left') });
    const first = await app.waitForTenant('left');
    assert.equal(first.status, 'failed');
    assert.equal(first.error, `Could not create the database: database ${name} already exists`);
    assert.deepEqual(await exists('left'), { database: true, user: false });
    assert.deepEqual(await query('left', 'SELECT * FROM kept'), []);

    await queryPostgres(`DROP DATABASE ${name}`);
    await queryPostgres(`CREATE ROLE ${name}`);
    await app.change('left', 'retry');
    const second = await app.waitForTenant('left');
    assert.equal(second.error, `Could not create the database: role ${name} already exists`);
    assert.deepEqual(await exists('left'), { database: false, user: true });

    await queryPostgres(`DROP ROLE ${name}`);
    await app.change('left', 'retry');
    assert.equal((await app.waitForTenant('left')).status, 'ready');
  });

  it('lose the database that they got when they are removed, but not one that they brought', async () => {
    // Like another server that hasn't noticed yet
    const open = await connectPostgres(await readConnection('initech'));
    const isClosed = new Promise((resolve) => open.on('error', resolve));

    for (const id of ['initech', 'globex']) {
      await app.change(id, 'delete');
      await app.removeForGood(id);
      const { status } = await app.requestControl(`/api/strapi-tenanted/tenants/${id}`, {
        token: app.apiToken,
      });
      assert.equal(status, 404, id);
    }
    await isClosed;
    assert.deepEqual(await exists('initech'), { database: false, user: false });
    assert.deepEqual(await exists('globex'), { database: true, user: true });
    assert.equal((await app.request('hooli', '/api/courses')).status, 200);
  });
});
