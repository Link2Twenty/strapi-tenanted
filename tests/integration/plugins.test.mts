import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { PASSWORD, startPlayground } from '../helpers/playground.mts';
import type { Playground } from '../helpers/playground.mts';

const COURSE = 'api::course.course';
const PAGE = 'plugin::diary.page';
const PAGES = `/content-manager/collection-types/${PAGE}`;
const TENANTS = ['acme', 'globex'];
/** What the plugin notices when a course is created */
const FROM_A_COURSE = [
  'document service',
  'event',
  'every event',
  'lifecycle',
  'lifecycle of a class',
];

// The plugin is in playground/src/plugins/diary. Acme has it off, and Globex has it on.
describe('A plugin that is off for one tenant', () => {
  let app: Playground;
  const tokens: Record<string, string> = {};

  const setPlugins = async (id: string, plugins: unknown) => {
    const { status, json } = await app.requestControl(`/api/strapi-tenanted/tenants/${id}`, {
      method: 'PUT',
      token: app.apiToken,
      body: { config: { plugins } },
    });
    assert.equal(status, 200, JSON.stringify(json));
  };
  const turnDiary = (id: string, isOn: boolean) =>
    setPlugins(id, { diary: isOn ? null : { enabled: false } });

  /** What the plugin noticed since the last time, for each tenant */
  const readHeard = () => {
    const { heard } = app.strapi.plugin('diary').service('log') as unknown as {
      heard: { by: string; tenant?: string }[];
    };
    const seen: Record<string, string[]> = {};
    for (const { by, tenant } of heard.splice(0)) (seen[tenant ?? 'nobody'] ??= []).push(by);
    for (const list of Object.values(seen)) list.sort();
    return seen;
  };
  /** The same, after events that Strapi sends when the content is already saved */
  const readAllHeard = async () => {
    await sleep(200);
    return readHeard();
  };
  const createCourse = (tenant: string) =>
    app.tenancy.run(tenant, () =>
      app.strapi.documents(COURSE).create({ data: { title: `${tenant} course` } })
    );
  const invoke = (name: string) =>
    app.strapi.cron.jobs.find((job) => job.name === name)!.job.invoke();
  const statusOf = async (tenant: string, path: string, options = {}) =>
    (await app.request(tenant, path, options)).status;
  const readPermissions = async (tenant: string, token = tokens[tenant]) => {
    const { json } = await app.request(tenant, '/admin/users/me/permissions', { token });
    return (json.data as { action: string; subject?: string }[]).filter(
      ({ action, subject }) => action.startsWith('plugin::diary.') || subject === PAGE
    );
  };

  before(async () => {
    app = await startPlayground({ settings: { DIARY: 'true' } });
    await Promise.all([
      app.createTenant('acme', {
        config: { plugins: { diary: { enabled: false }, graphql: { enabled: false } } },
      }),
      app.createTenant('globex'),
    ]);
    for (const tenant of TENANTS) tokens[tenant] = (await app.loginAsNewAdmin(tenant)).token;
  });

  after(() => app?.stop());

  beforeEach(() => readAllHeard());

  it('answers as if its routes are not there, however it added them', async () => {
    const paths = ['/api/diary/pages', '/api/diary-typed', '/diary-late', '/diary-direct'];
    for (const path of paths) {
      assert.equal(await statusOf('acme', path), 404, path);
      assert.equal(await statusOf('globex', path), 200, path);
    }
    for (const tenant of TENANTS) {
      const status = tenant === 'acme' ? 404 : 200;
      assert.equal(await statusOf(tenant, '/diary/pages', { token: tokens[tenant] }), status);
      const query = { method: 'POST', body: { query: '{ __typename }' } };
      assert.equal(await statusOf(tenant, '/graphql', query), status, `GraphQL at ${tenant}`);
    }

    // Nobody can tell it from a route that never was
    const [off, missing] = await Promise.all(
      ['/api/diary/pages', '/api/nothing'].map((path) => app.request('acme', path))
    );
    assert.deepEqual(off.json, missing.json);
  });

  it('is not in the admin panel, and its content is out of reach', async () => {
    assert.deepEqual(await readPermissions('acme'), []);
    assert.ok((await readPermissions('globex')).length > 1);

    for (const tenant of TENANTS) {
      const token = tokens[tenant];
      assert.equal(await statusOf(tenant, PAGES, { token }), tenant === 'acme' ? 403 : 200);
      const { json } = await app.request(tenant, '/admin/plugins', { token });
      const names = json.plugins.map(({ name }: { name: string }) => name);
      assert.equal(names.includes('diary'), tenant === 'globex');
      // The rest of the content is still there
      const courses = `/content-manager/collection-types/${COURSE}`;
      assert.equal(await statusOf(tenant, courses, { token }), 200);
    }
  });

  it("does not hear about the tenant's content or requests", async () => {
    await Promise.all(TENANTS.map(createCourse));

    assert.deepEqual(await readAllHeard(), { globex: ['first event', ...FROM_A_COURSE].sort() });

    const headers = await Promise.all(
      TENANTS.map(async (tenant) => (await app.request(tenant, '/api/courses')).headers['x-diary'])
    );
    assert.deepEqual(headers, [undefined, 'on']);
  });

  it('does no scheduled work for them', async () => {
    await invoke('diary');
    assert.deepEqual(readHeard(), { globex: ['scheduled job'] });
  });

  it('lets nobody in to the rest of the API', async () => {
    const letIn: string[] = [];
    for (const tenant of TENANTS) {
      await app.handleRequest(tenant, async (ctx) => {
        ctx.request.headers['x-diary-key'] = 'open';
        // Like a route of the app that asks for this way to sign in
        ctx.state.route = {
          info: { type: 'content-api' },
          config: { auth: { strategies: ['diary'] } },
        };
        await app.strapi.get('auth').authenticate(ctx, async () => letIn.push(tenant));
      });
    }
    assert.deepEqual(letIn, ['globex']);
  });

  it('can be told to allow its work after a request, and the error says how', async () => {
    const { late, writeLater } = app.strapi.plugin('diary').service('log') as any;
    late.isOn = true;
    try {
      await app.handleRequest('globex', () => writeLater('service'));
      for (let tries = 0; late.errors.length === 0; tries += 1) {
        assert.ok(tries < 100, 'It was not refused');
        await sleep(20);
      }
    } finally {
      late.isOn = false;
    }
    assert.match(
      late.errors[0],
      /the tenant "globex".*backgroundWork: \{ 'plugin::diary': true \}/
    );
  });

  it('can change while Strapi runs, also for a job that was already planned', async () => {
    assert.equal(await statusOf('globex', '/api/diary/plan', { method: 'POST' }), 200);
    await invoke('globex:diary-planned');
    assert.deepEqual(readHeard(), { globex: ['planned job'] });

    await turnDiary('globex', false);
    try {
      await invoke('globex:diary-planned');
      await createCourse('globex');
      assert.deepEqual(await readAllHeard(), {});
      assert.equal(await statusOf('globex', '/api/diary/pages'), 404);
    } finally {
      await turnDiary('globex', true);
    }
    await createCourse('globex');
    assert.deepEqual(await readAllHeard(), { globex: FROM_A_COURSE });
    assert.equal(await statusOf('globex', '/api/diary/pages'), 200);
  });

  it('keeps its content and permissions for when it is turned on again', async () => {
    const email = 'editor@globex.test';
    await app.tenancy.run('globex', async () => {
      await app.strapi.db.query(PAGE).create({ data: { text: 'Dear diary' } });
      const role = await app.strapi
        .service('admin::role')
        .create({ name: 'Writer', description: '' });
      await app.strapi.service('admin::role').assignPermissions(role.id, [
        { action: 'plugin::diary.read' },
        {
          action: 'plugin::content-manager.explorer.read',
          subject: PAGE,
          properties: { fields: ['text'] },
        },
      ]);
      await app.strapi.service('admin::user').create({
        firstname: 'Wendy',
        lastname: 'Writer',
        email,
        password: PASSWORD,
        isActive: true,
        roles: [role.id],
      });
    });
    const token = (await app.login('globex', email)).json.data.token;
    assert.equal((await readPermissions('globex', token)).length, 2);

    await turnDiary('globex', false);
    try {
      // Strapi removes permissions that it doesn't know when it starts
      await app.migrate('globex');
      assert.equal(await statusOf('globex', PAGES, { token }), 403);
      assert.deepEqual(await readPermissions('globex', token), []);
    } finally {
      await turnDiary('globex', true);
    }

    assert.equal((await readPermissions('globex', token)).length, 2);
    const { json } = await app.request('globex', PAGES, { token });
    assert.deepEqual(
      json.results.map(({ text }: { text: string }) => text),
      ['Dear diary']
    );
  });

  it('is on for the root user on the control hostname', async () => {
    assert.equal((await app.requestControl('/api/diary/pages')).status, 200);
  });
});
