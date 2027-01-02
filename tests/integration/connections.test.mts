import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import mysql from 'mysql2/promise';

import {
  cleanMysql,
  copyMysqlDatabase,
  createMysqlDatabase,
  server,
  startOtherMysql,
  withRoot,
} from '../../scripts/lib/mysql.mts';
import { hostOf, startPlayground } from '../helpers/playground.mts';
import type { Playground, RequestOptions } from '../helpers/playground.mts';
import type { ConnectionOptions, RowDataPacket } from 'mysql2/promise';

const COURSE = 'api::course.course';
type Settings = ConnectionOptions;
// How long another Strapi can take to notice that something changed
const NOTICE_MS = 11_000;

// On the shared server, except for "bank"
const TENANTS = ['acme', 'globex', 'hooli', 'bank'];

describe('Tenants with a connection of their own', () => {
  let app: Playground;
  let other: Settings;
  let anotherServer: number;

  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  // In MySQL directly, so a mistake in the plugin can't hide itself
  const read = (settings: Settings | undefined, sql: string, values?: unknown[]) =>
    withRoot(
      async (connection) => (await connection.query<RowDataPacket[]>(sql, values))[0],
      settings
    );
  const titlesIn = async (settings: Settings | undefined, database: string) => {
    const rows = await read(settings, 'SELECT DISTINCT title FROM ??.courses ORDER BY title', [
      database,
    ]);
    return rows.map(({ title }) => title);
  };
  const listDatabases = async (settings?: Settings) =>
    (
      await read(
        settings,
        'SELECT schema_name AS name FROM information_schema.schemata WHERE schema_name LIKE ?',
        [`${app.prefix}%`]
      )
    )
      .map(({ name }) => name.slice(app.prefix.length))
      .sort();
  const hasUser = async (name: string) =>
    (await read(undefined, 'SELECT user FROM mysql.user WHERE user = ?', [name])).length === 1;

  const put = (id: string, connection: unknown) =>
    app.requestControl(`/api/strapi-tenanted/tenants/${id}`, {
      method: 'PUT',
      token: app.apiToken,
      body: { connection },
    });
  const readConnection = async (id: string) => {
    const [row] = await app.tenancy.runInControlDatabase(() =>
      app.strapi.db.connection('strapi_tenanted_tenants').where({ tenant_id: id })
    );
    return JSON.parse(app.strapi.service('admin::encryption').decrypt(row.connection));
  };
  const publish = (id: string, title: string) =>
    app.tenancy.run(id, () =>
      app.strapi.documents(COURSE).create({ data: { title }, status: 'published' })
    );
  const find = async (id: string, options?: RequestOptions) => {
    const { status, json } = await app.request(id, '/api/courses?sort=title', options);
    return status === 200 ? json.data.map(({ title }: { title: string }) => title) : status;
  };
  const copyTo = async (id: string, target: Settings) => {
    const from = await mysql.createConnection({ ...server, ...(await readConnection(id)) });
    const to = await mysql.createConnection(target);
    try {
      await copyMysqlDatabase(from, to);
    } finally {
      await Promise.all([from.end(), to.end()]);
    }
  };

  before(async () => {
    other = startOtherMysql();
    app = await startPlayground();
    const connection = await createMysqlDatabase(app.databaseOf('bank'), other);
    await Promise.all(
      TENANTS.map((id) => app.createTenant(id, id === 'bank' ? { connection } : {}))
    );
    for (const id of TENANTS) {
      await app.allowPublic(id, `${COURSE}.find`);
      await publish(id, id);
    }
    anotherServer = await app.startAnotherServer();
  });

  after(async () => {
    try {
      await app?.stop();
    } finally {
      if (app) await cleanMysql(app.env, other);
    }
  });

  it('can have a server for themselves, which nobody else gets to', async () => {
    await Promise.all(
      Array.from({ length: 200 }, async (_, i) => {
        const id = TENANTS[i % TENANTS.length];
        assert.deepEqual(await find(id), [id]);
      })
    );
    assert.deepEqual(await listDatabases(other), ['bank']);
    assert.deepEqual(await listDatabases(), ['acme', 'globex', 'hooli', 'root']);
    assert.deepEqual(await titlesIn(other, app.databaseOf('bank')), ['bank']);
    assert.deepEqual(await titlesIn(undefined, app.databaseOf('root')), []);
  });

  it('need SSL settings that fit that server', async () => {
    const wrong: [boolean, RegExp][] = [
      [false, /insecure transport/],
      // It signed its own certificate
      [true, /self-signed certificate/],
    ];
    for (const [ssl, reason] of wrong) {
      const { status, json } = await put('bank', { ssl });
      assert.equal(status, 400, JSON.stringify(json));
      assert.match(json.error.message, reason);
    }
    assert.deepEqual(await find('bank'), ['bank']);
    // The others keep the shared settings
    assert.equal((await readConnection('acme')).ssl, undefined);
  });

  it('can get a new password while visitors keep coming', async () => {
    const name = app.databaseOf('acme');
    const password = crypto.randomUUID();
    const servers = [undefined, anotherServer];
    // MySQL can keep the old one for a while, so that nothing fails until every server has the new one
    await read(undefined, 'ALTER USER ? IDENTIFIED BY ? RETAIN CURRENT PASSWORD', [name, password]);
    const wrong = await put('acme', { password: 'typo' });
    assert.equal(wrong.status, 400);
    assert.match(wrong.json.error.message, /Could not open the database: Access denied/);

    let isDone = false;
    const visit = async (port?: number) => {
      let visits = 0;
      for (; !isDone; visits += 1) assert.deepEqual(await find('acme', { port }), ['acme']);
      return visits;
    };
    const change = async () => {
      try {
        const { status, json } = await put('acme', { password });
        assert.equal(status, 200, JSON.stringify(json));
        assert.equal(json.data.status, 'ready');
        assert.ok(!JSON.stringify(json).includes(password));
        await sleep(NOTICE_MS);
      } finally {
        isDone = true;
      }
    };
    const [, ...visits] = await Promise.all([
      change(),
      ...servers.flatMap((port) => Array.from({ length: 4 }, () => visit(port))),
    ]);
    assert.ok(
      visits.every((count) => count > 10),
      String(visits)
    );

    // Now everyone has to connect again, and can only do that with the new one
    await read(undefined, 'ALTER USER ? DISCARD OLD PASSWORD', [name]);
    const open = await read(
      undefined,
      'SELECT id FROM information_schema.processlist WHERE user = ?',
      [name]
    );
    assert.ok(open.length > 0);
    for (const { id } of open) await read(undefined, 'KILL ?', [id]);
    for (const port of servers) {
      // It can take a moment before Strapi notices. Until then, it gives a status and no titles
      for (let tries = 0; tries < 50; tries += 1) {
        if (Array.isArray(await find('acme', { port }))) break;
        await sleep(100);
      }
      assert.deepEqual(await find('acme', { port }), ['acme']);
    }
  });

  it('can only move to a copy of their own database, while they are paused', async () => {
    const target = await createMysqlDatabase(app.databaseOf('globex'), other);
    const running = await put('globex', target);
    assert.equal(running.status, 409);
    assert.match(running.json.error.message, /Pause "globex" first/);

    await app.change('globex', 'pause');
    const empty = await put('globex', target);
    assert.equal(empty.status, 409);
    assert.match(empty.json.error.message, /doesn't have the content of "globex"/);

    // Someone who copies the wrong one
    await copyTo('hooli', target);
    const mixedUp = await put('globex', target);
    assert.equal(mixedUp.status, 409);
    assert.match(mixedUp.json.error.message, /doesn't have the content of "globex"/);

    const { password, ...withoutPassword } = target;
    const unsafe = await put('globex', withoutPassword);
    assert.equal(unsafe.status, 400);
    assert.match(unsafe.json.error.message, /Send "connection.password" too/);

    await withRoot(async (connection) => {
      await connection.query('DROP DATABASE ??', [target.database]);
      await connection.query('CREATE DATABASE ?? CHARACTER SET utf8mb4', [target.database]);
    }, other);
    await copyTo('globex', target);
    const { status, json } = await put('globex', target);
    assert.equal(status, 200, JSON.stringify(json));
    assert.equal(json.data.status, 'paused');
    assert.equal(await find('globex'), 503);
    assert.ok(!JSON.stringify(json).includes(password));

    assert.equal((await app.change('globex', 'resume')).json.data.status, 'ready');
    await sleep(NOTICE_MS);
    for (const port of [undefined, anotherServer]) {
      assert.deepEqual(await find('globex', { port }), ['globex']);
    }

    // What is saved from now on is only on the new server
    const { token } = await app.loginAsNewAdmin('globex');
    const saved = await app.request(
      'globex',
      `/content-manager/collection-types/${COURSE}/actions/publish`,
      { method: 'POST', token, body: { title: 'moved' }, port: anotherServer }
    );
    assert.ok([200, 201].includes(saved.status), JSON.stringify(saved.json));
    assert.deepEqual(await find('globex'), ['globex', 'moved']);
    assert.deepEqual(await titlesIn(other, target.database), ['globex', 'moved']);
    assert.deepEqual(await titlesIn(undefined, target.database), ['globex']);
    for (const id of ['acme', 'hooli', 'bank']) assert.deepEqual(await find(id), [id]);

    // Commands and other processes find it there too
    await app.migrate('globex');
    const { host, port } = await app.tenancy.run('globex', () => {
      const { connection } = app.strapi.db.config.connection;
      return connection as ConnectionOptions;
    });
    assert.deepEqual([host, port], [other.host, other.port]);
  });

  it('can move back, and keep working if the other server is gone', async () => {
    // As if it is somewhere that nobody answers
    const { password, ...connection } = await readConnection('globex');
    const lost = { ...connection, password: 'changed' };
    await app.change('globex', 'pause');
    await app.tenancy.runInControlDatabase(() =>
      app.strapi.db
        .connection('strapi_tenanted_tenants')
        .where({ tenant_id: 'globex' })
        .update({
          connection: app.strapi.service('admin::encryption').encrypt(JSON.stringify(lost)),
        })
    );
    // The one that the plugin created is still there, with the content from before the move
    const name = app.databaseOf('globex');
    await read(undefined, 'ALTER USER ? IDENTIFIED BY ?', [name, password]);
    const { status, json } = await put('globex', { host: null, port: null, ssl: null, password });
    assert.equal(status, 200, JSON.stringify(json));
    assert.deepEqual(await readConnection('globex'), { database: name, user: name, password });
    await app.change('globex', 'resume');
    assert.deepEqual(await find('globex'), ['globex']);
  });

  it('lose only what the plugin created when they are removed', async () => {
    const shared = `${app.prefix}everyone`;
    await read(undefined, 'CREATE USER ? IDENTIFIED BY ?', [shared, 'shared-password']);
    await read(undefined, 'GRANT ALL PRIVILEGES ON ??.* TO ?', [app.databaseOf('hooli'), shared]);
    const changed = await put('hooli', { user: shared, password: 'shared-password' });
    assert.equal(changed.status, 200, JSON.stringify(changed.json));
    assert.deepEqual(await find('hooli'), ['hooli']);

    for (const id of ['hooli', 'globex', 'bank']) {
      await app.change(id, 'delete');
      await app.removeForGood(id);
      const { status } = await app.requestControl(`/api/strapi-tenanted/tenants/${id}`, {
        token: app.apiToken,
      });
      assert.equal(status, 404, id);
    }
    // It created the first two, but "globex" got another one since, even if that was the same again
    assert.deepEqual(await listDatabases(), ['acme', 'globex', 'root']);
    assert.deepEqual(await listDatabases(other), ['bank', 'globex']);
    assert.equal(await hasUser(app.databaseOf('hooli')), false);
    assert.equal(await hasUser(shared), true);
  });

  it('refuses the address of a tenant on another server that is already used', async () => {
    const id = 'copy';
    const connection = await createMysqlDatabase(app.databaseOf(id), other);
    await app.createTenant(id, { connection });
    const { status } = await app.postTenant({
      id: 'copy-2',
      hostname: hostOf('copy-2'),
      connection: { ...connection, host: 'localhost' },
    });
    assert.equal(status, 409);
  });
});
