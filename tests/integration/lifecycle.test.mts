import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { withRoot } from '../../scripts/lib/mysql.mts';
import { findFreePort, hostOf, PASSWORD, startPlayground } from '../helpers/playground.mts';
import type { Playground } from '../helpers/playground.mts';
import type { RowDataPacket } from 'mysql2/promise';

const COURSE = 'api::course.course';
const DAY = 24 * 60 * 60_000;

describe('Pausing and deleting tenants in the playground', () => {
  let app: Playground;

  // Looks in MySQL directly
  const listDatabases = () =>
    withRoot(async (connection) => {
      const [databases] = await connection.query<RowDataPacket[]>(
        'SELECT schema_name AS name FROM information_schema.schemata WHERE schema_name LIKE ?',
        [`${app.prefix}%`]
      );
      const [users] = await connection.query<RowDataPacket[]>(
        'SELECT user AS name FROM mysql.user WHERE user LIKE ?',
        [`${app.prefix}%`]
      );
      const shorten = (rows: RowDataPacket[]) =>
        rows.map(({ name }) => name.replace(app.prefix, '')).sort();
      return { databases: shorten(databases), users: shorten(users) };
    });

  const register = async (tenant: string) => {
    const { status, json } = await app.request(tenant, '/api/auth/local/register', {
      method: 'POST',
      body: { username: 'learner', email: 'learner@example.com', password: PASSWORD },
    });
    assert.equal(status, 200);
    return json;
  };
  const getMe = (tenant: string, token: string) => app.request(tenant, '/api/users/me', { token });

  before(async () => {
    // Setting up and migrating a tenant starts a second Strapi, which can't open the same port
    app = await startPlayground({ settings: { OWN_PORT: String(await findFreePort()) } });
    await app.createTenants('acme', 'globex');
    await app.tenancy.run('acme', () =>
      app.strapi.documents(COURSE).create({ data: { title: 'Acme' }, status: 'published' })
    );
    await app.allowPublic('acme', `${COURSE}.find`);
  });

  after(() => app?.stop());

  it('are set up while a plugin has a port of its own open', async () => {
    const response = await fetch(`http://127.0.0.1:${app.env.OWN_PORT}`);
    assert.equal(await response.text(), 'open');
  });

  it('are fine again after migrating, if their last change was not finished', async () => {
    const setError = (error: string) =>
      app.tenancy.runInControlDatabase(() =>
        app.strapi.db
          .query('plugin::strapi-tenanted.tenant')
          .update({ where: { tenantId: 'globex' }, data: { error } })
      );
    const provisioner = app.strapi.service('plugin::strapi-tenanted.provisioner') as any;
    const readError = async () => (await provisioner.find('globex')).error;
    await setError('bootstrap failed');
    assert.equal(await readError(), 'bootstrap failed');
    await app.migrate('globex');
    assert.equal(await readError(), null);
  });

  it('pauses only the tenant that was asked for, and starts it again', async () => {
    const { token } = await app.loginAsNewAdmin('acme');

    const paused = await app.change('acme', 'pause');
    assert.equal(paused.status, 200);
    assert.equal(paused.json.data.status, 'paused');
    for (const url of ['/api/courses', '/admin/init', '/uploads/a.png', '/robots.txt']) {
      const { status, json } = await app.request('acme', url);
      assert.equal(status, 503, url);
      assert.equal(json.error.message, 'This site is paused');
    }
    assert.equal((await app.request('globex', '/admin/init')).status, 200);
    // Tenants that are paused still get updates, so they can start again straight away
    await app.migrate();

    const resumed = await app.change('acme', 'resume');
    assert.equal(resumed.json.data.status, 'ready');
    assert.equal((await app.request('acme', '/api/courses')).json.data[0].title, 'Acme');
    // Nobody was signed out
    assert.equal((await app.request('acme', '/admin/users/me', { token })).status, 200);
  });

  it('keeps the database and files of a deleted tenant for 30 days', async () => {
    const { token } = await app.loginAsNewAdmin('acme');
    const { url } = await app.upload('acme', token, 'a.txt', 'text/plain', 'Keep me');
    const before = await listDatabases();

    const { status, json } = await app.change('acme', 'delete');
    assert.equal(status, 200);
    assert.equal(json.data.status, 'deleted');
    const days = (Date.parse(json.data.purgeAt) - Date.now()) / DAY;
    assert.ok(days > 29.9 && days <= 30, `${days} days`);

    assert.equal((await app.request('acme', '/api/courses')).status, 404);
    assert.equal((await app.request('acme', '/admin/init')).status, 404);
    const again = await app.postTenant({ id: 'acme', hostname: 'new.test' });
    assert.equal(again.status, 409);
    const sameHost = await app.postTenant({ id: 'new', hostname: hostOf('acme') });
    assert.equal(sameHost.status, 409);

    const { job } = app.strapi.cron.jobs.find(({ name }) => name === 'strapi-tenanted:purge')!;
    assert.ok(job.nextInvocation()!.getTime() - Date.now() <= 60 * 60_000);

    // The job that runs every hour has nothing to do yet
    await app.strapi.service('plugin::strapi-tenanted.lifecycle').purgeDue();
    assert.deepEqual(await listDatabases(), before);

    // As if the app was updated in the meantime
    await withRoot((connection) =>
      connection.query<RowDataPacket[]>('UPDATE ??.strapi_database_schema SET hash = ?', [
        app.databaseOf('acme'),
        'old',
      ])
    );
    assert.equal((await app.change('acme', 'restore')).status, 200);
    assert.equal((await app.waitForTenant('acme')).status, 'ready');
    assert.equal((await app.request('acme', url)).json, 'Keep me');
    assert.equal((await app.request('acme', '/api/courses')).json.data[0].title, 'Acme');
    assert.equal((await app.request('acme', '/admin/users/me', { token })).status, 200);
  });

  it('then removes them for good, and nothing else', async () => {
    const learner = await register('acme');
    assert.equal((await getMe('acme', learner.jwt)).status, 200);
    const before = await listDatabases();
    assert.ok(before.databases.includes('acme') && before.users.includes('acme'));

    await app.change('acme', 'delete');
    await app.removeForGood('acme');

    const without = (names: string[]) => names.filter((name: string) => name !== 'acme');
    assert.deepEqual(await listDatabases(), {
      databases: without(before.databases),
      users: without(before.users),
    });
    assert.equal(fs.existsSync(path.dirname(app.folderOf('acme'))), false);
    assert.ok(fs.existsSync(app.folderOf('globex')));
    assert.equal((await app.change('acme', 'restore')).status, 404);
    assert.equal((await app.request('globex', '/admin/init')).status, 200);

    // Another customer gets the same id and hostname, and their first user the same user id
    await app.createTenants('acme');
    const newLearner = await register('acme');
    assert.equal(newLearner.user.id, learner.user.id);
    assert.equal((await getMe('acme', newLearner.jwt)).status, 200);
    assert.equal((await getMe('acme', learner.jwt)).status, 401);
  });

  it('only accepts API tokens with the right permission', async () => {
    const action = 'plugin::strapi-tenanted.tenants';
    const token = await app.createApiToken(undefined, [`${action}.pause`, `${action}.resume`]);

    assert.equal((await app.change('globex', 'delete', token)).status, 403);
    assert.equal((await app.change('globex', 'pause', token)).status, 200);
    assert.equal((await app.change('globex', 'resume', token)).status, 200);
    assert.equal((await app.change('missing', 'pause')).status, 404);

    const { json, status } = await app.change('globex', 'restore');
    assert.equal(status, 409);
    assert.equal(json.error.message, `Can't restore "globex", because it is running`);
  });
});
