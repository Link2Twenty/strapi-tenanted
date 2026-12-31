import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { CONTROL_HOST, hostOf, INTERNAL_KEY, startPlayground } from '../helpers/playground.mts';
import type { Playground, RequestOptions } from '../helpers/playground.mts';

const COURSE = 'api::course.course';
const TENANTS = 'plugin::strapi-tenanted.tenants';
const REGISTRATION = /registrationToken|registrationUrl|auth\/register/;

const permission = (action: string, subject: string | null = null, properties = {}) => ({
  action,
  subject,
  properties,
  conditions: [],
});
type Permission = ReturnType<typeof permission>;
const explorer = (action: string) =>
  permission(`plugin::content-manager.explorer.${action}`, COURSE, { fields: ['title', 'topics'] });
const CONTENT = [
  explorer('read'),
  explorer('create'),
  permission('plugin::upload.read'),
  permission('plugin::upload.assets.update'),
];
const toolsFor = (...actions: string[]) =>
  actions.map((action) => permission(`${TENANTS}.${action}`));

describe('MCP in the playground', () => {
  let app: Playground;
  // One for each tenant, and one for the root user
  const tokens: Record<string, string> = {};

  /** Sends a request to the MCP server, the way that an AI client does */
  const send = async (
    host: string,
    token: string,
    method: string,
    params = {},
    internal?: RequestOptions['internal']
  ) => {
    const { status, json } = await app.requestHost(host, '/mcp', {
      method: 'POST',
      token,
      internal,
      accept: 'application/json, text/event-stream',
      body: { jsonrpc: '2.0', id: 1, method, params },
    });
    // The answer comes as an event stream
    const event = typeof json === 'string' && json.match(/^data: (.*)$/m);
    return { status, ...(event ? JSON.parse(event[1]) : json) };
  };
  const listTools = async (host: string, token: string) => {
    const { status, result } = await send(host, token, 'tools/list');
    assert.equal(status, 200);
    return result.tools.map(({ name }: { name: string }) => name);
  };
  const call = async (
    host: string,
    token: string,
    name: string,
    args = {},
    internal?: RequestOptions['internal']
  ) => {
    const { result, error } = await send(
      host,
      token,
      'tools/call',
      { name, arguments: args },
      internal
    );
    const text =
      error?.message ?? result.content.map((content: { text: string }) => content.text).join('\n');
    return { text, isError: Boolean(error ?? result.isError), data: result?.structuredContent };
  };

  /** Creates an Admin token in the admin panel's API. Without a tenant, it is for the root user */
  const createToken = async (
    tenant: string | undefined,
    adminPermissions: Permission[],
    admin?: { token: string }
  ) => {
    const { token } = admin ?? (await app.loginAsNewAdmin(tenant));
    const { status, json } = await app.requestHost(
      tenant ? hostOf(tenant) : CONTROL_HOST,
      '/admin/admin-tokens',
      {
        method: 'POST',
        token,
        body: { name: crypto.randomUUID(), description: '', lifespan: null, adminPermissions },
      }
    );
    assert.equal(status, 201, JSON.stringify(json));
    return json.data.accessKey;
  };

  const callAsRoot = (name: string, args?: object) => call(CONTROL_HOST, tokens.root, name, args);
  const waitUntil = async (id: string, status: string) => {
    for (;;) {
      const { data } = (await callAsRoot('tenants_get', { id })).data;
      if (data.status === status) return data;
      assert.equal(data.status, 'provisioning', data.error);
      await sleep(100);
    }
  };

  before(async () => {
    app = await startPlayground();
    await app.createTenants('acme', 'globex');
    for (const tenant of ['acme', 'globex']) {
      tokens[tenant] = await createToken(tenant, CONTENT);
      await app.tenancy.run(tenant, () =>
        app.strapi.documents(COURSE).create({ data: { title: `${tenant} course` } })
      );
      const { token } = await app.loginAsNewAdmin(tenant);
      await app.upload(tenant, token, `${tenant}.txt`, 'text/plain', tenant);
    }
    const all = toolsFor('read', 'create', 'update', 'pause', 'delete');
    tokens.root = await createToken(undefined, [...CONTENT, ...all]);
  });

  after(() => app?.stop());

  describe("Strapi's own tools", () => {
    it('only read the content and files of their own tenant while calls overlap', async () => {
      const results = await Promise.all(
        Array.from({ length: 100 }, async (_, i) => {
          const tenant = i % 2 ? 'acme' : 'globex';
          const courses = await call(hostOf(tenant), tokens[tenant], 'list_course');
          const assets = await call(hostOf(tenant), tokens[tenant], 'media_list_assets');
          return { tenant, courses, assets };
        })
      );
      for (const { tenant, courses, assets } of results) {
        assert.deepEqual(
          courses.data.results.map(({ title }: { title: string }) => title),
          [`${tenant} course`]
        );
        assert.deepEqual(
          assets.data.results.map(({ name }: { name: string }) => name),
          [`${tenant}.txt`]
        );
      }
      // Nothing of a customer is in the control database
      const root = await Promise.all(
        ['list_course', 'media_list_assets'].map((n) => callAsRoot(n))
      );
      for (const { data } of root) assert.deepEqual(data.results, []);
    });

    it('only change the content and files of their own tenant', async () => {
      const host = hostOf('acme');
      const created = await call(host, tokens.acme, 'create_course', {
        data: { title: 'Made over MCP' },
      });
      assert.equal(created.isError, false, created.text);
      const [asset] = (await call(host, tokens.acme, 'media_list_assets')).data.results;
      const renamed = await call(host, tokens.acme, 'media_update_asset', {
        id: asset.id,
        name: 'renamed.txt',
      });
      assert.equal(renamed.isError, false, renamed.text);

      // Both tenants have a file with this id
      const other = await call(hostOf('globex'), tokens.globex, 'media_get_asset', {
        id: asset.id,
      });
      assert.equal(other.data.data.name, 'globex.txt');
      const { data } = await call(hostOf('globex'), tokens.globex, 'list_course');
      assert.equal(data.pagination.total, 1);
    });

    it('do not accept a token from anywhere else', async () => {
      for (const [owner, token] of Object.entries(tokens)) {
        for (const [name, host] of [
          ['acme', hostOf('acme')],
          ['globex', hostOf('globex')],
          ['root', CONTROL_HOST],
        ]) {
          const { status } = await send(host, token, 'tools/list');
          assert.equal(status, name === owner ? 200 : 401, `${owner}'s token at ${name}`);
        }
      }
    });

    it('find the tenant from inside the network as well', async () => {
      const ask = (id: string, token: string) =>
        call('strapi:1337', token, 'media_list_assets', {}, { '': id, key: INTERNAL_KEY });
      const { data } = await ask('globex', tokens.globex);
      assert.deepEqual(
        data.results.map(({ name }: { name: string }) => name),
        ['globex.txt']
      );
    });
  });

  describe('tools for managing tenants', () => {
    it('depend on the permissions of the token', async () => {
      const ours = async (token: string) =>
        (await listTools(CONTROL_HOST, token)).filter((name: string) =>
          name.startsWith('tenants_')
        );
      const readOnly = await createToken(undefined, toolsFor('read'));

      assert.deepEqual(await ours(readOnly), [
        'tenants_list',
        'tenants_get',
        'tenants_check_health',
      ]);
      assert.equal((await ours(tokens.root)).length, 9);
      const refused = await call(CONTROL_HOST, readOnly, 'tenants_pause', { id: 'acme' });
      assert.ok(refused.isError);
      assert.equal((await callAsRoot('tenants_get', { id: 'acme' })).data.data.status, 'ready');
    });

    it('find tenants by status, id and hostname', async () => {
      const list = async (args: object) => {
        const { data, text, isError } = await callAsRoot('tenants_list', args);
        assert.ok(!isError, text);
        return { ids: data.results.map(({ id }: { id: string }) => id), ...data.pagination };
      };
      assert.deepEqual((await list({})).ids, ['acme', 'globex']);
      assert.deepEqual((await list({ search: 'GLOBEX.example' })).ids, ['globex']);
      assert.deepEqual((await list({ status: 'paused' })).ids, []);
      assert.deepEqual(await list({ page: 2, pageSize: 1 }), {
        ids: ['globex'],
        page: 2,
        pageSize: 1,
        pageCount: 2,
        total: 2,
      });
    });

    it('create a tenant that works, without secrets in the answer', async () => {
      const hostname = hostOf('initech');
      const created = await callAsRoot('tenants_create', { id: 'initech', hostname });
      assert.equal(created.data.data.status, 'provisioning', created.text);

      const ready = await waitUntil('initech', 'ready');
      assert.equal(ready.hostname, hostname);
      assert.equal((await app.request('initech', '/admin/init')).json.data.hasAdmin, true);
      for (const text of [created.text, JSON.stringify(ready)]) {
        assert.doesNotMatch(text, REGISTRATION);
        assert.doesNotMatch(text, /password|connection/i);
      }

      const health = await callAsRoot('tenants_check_health', {});
      assert.deepEqual(health.data, { isHealthy: true, tenants: 3, problems: [] }, health.text);

      const again = await callAsRoot('tenants_create', { id: 'initech', hostname });
      assert.ok(again.isError);
      assert.match(again.text, /already used/);
      const admin = { email: 'a@example.test', firstname: 'A', lastname: 'B' };
      const withAdmin = { id: 'hooli', hostname: hostOf('hooli'), admin };
      const refused = await callAsRoot('tenants_create', withAdmin);
      assert.ok(refused.isError);
      assert.match(refused.text, /Invite the first admin user from the admin panel/);
      const withConfig = { id: 'hooli', hostname: hostOf('hooli'), config: { admin: {} } };
      assert.match(
        (await callAsRoot('tenants_create', withConfig)).text,
        /does not accept admin, connection, storage or config/
      );
    });

    it('change hostnames, pause, resume and restore', async () => {
      const id = 'globex';
      const associatedHostnames = ['app.globex.test'];
      const updated = await callAsRoot('tenants_update_hostnames', {
        id,
        associatedHostnames,
      });
      assert.deepEqual(updated.data.data.associatedHostnames, associatedHostnames, updated.text);
      const found = await callAsRoot('tenants_list', { search: 'app.globex' });
      assert.equal(found.data.results[0].id, id);

      const moved = await callAsRoot('tenants_update_hostnames', {
        id,
        hostname: 'cms.globex.test',
      });
      assert.equal(moved.data.data.hostname, 'cms.globex.test', moved.text);
      assert.equal((await app.requestHost('cms.globex.test', '/admin/init')).status, 200);
      assert.equal((await app.request(id, '/admin/init')).status, 404);
      await callAsRoot('tenants_update_hostnames', { id, hostname: hostOf(id) });

      const getStatus = async () => (await app.request(id, '/admin/init')).status;
      assert.equal((await callAsRoot('tenants_pause', { id })).data.data.status, 'paused');
      assert.equal(await getStatus(), 503);
      const twice = await callAsRoot('tenants_pause', { id });
      assert.match(twice.text, /Can't pause "globex", because it is paused/);
      await callAsRoot('tenants_resume', { id });
      await waitUntil(id, 'ready');
      assert.equal(await getStatus(), 200);

      // Only a person can delete it
      assert.equal((await app.change(id, 'delete')).status, 200);
      const { data } = (await callAsRoot('tenants_get', { id })).data;
      assert.equal(data.status, 'deleted');
      assert.ok(Date.parse(data.purgeAt) > Date.now());
      await callAsRoot('tenants_restore', { id });
      await waitUntil(id, 'ready');
      assert.equal(await getStatus(), 200);
    });

    it('do nothing for a tenant, even one that gives itself the permissions', async () => {
      const hidden = await listTools(hostOf('acme'), tokens.acme);
      assert.ok(hidden.includes('list_course'));
      assert.ok(!hidden.some((name: string) => name.startsWith('tenants_')));

      const admin = await app.loginAsNewAdmin('acme');
      const all = toolsFor('read', 'create', 'update', 'pause', 'delete');
      await app.tenancy.run('acme', async () => {
        const roles = app.strapi.service('admin::role');
        await roles.addPermissions((await roles.getSuperAdmin()).id, all);
      });
      const token = await createToken('acme', all, admin);

      for (const [name, args] of [
        ['tenants_list', {}],
        ['tenants_get', { id: 'globex' }],
        ['tenants_create', { id: 'evil', hostname: 'evil.test' }],
        ['tenants_retry', { id: 'globex' }],
        ['tenants_update_hostnames', { id: 'globex', hostname: 'evil.test' }],
        ['tenants_pause', { id: 'globex' }],
        ['tenants_resume', { id: 'globex' }],
        ['tenants_restore', { id: 'globex' }],
      ] as const) {
        const { isError, text, data } = await call(hostOf('acme'), token, name, args);
        assert.ok(isError, name);
        assert.match(text, /only be managed on the control hostname/, name);
        assert.equal(data, undefined, name);
      }
      assert.equal((await send(CONTROL_HOST, token, 'tools/list')).status, 401);
      const { ids } = await callAsRoot('tenants_list', { search: 'evil' }).then(({ data }) => ({
        ids: data.results.map(({ id }: { id: string }) => id),
      }));
      assert.deepEqual(ids, []);
    });
  });
});
