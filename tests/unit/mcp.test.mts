import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { createApp } from '../helpers/app.mts';
import type { App } from '../helpers/app.mts';

describe('MCP tools', () => {
  let app: App;

  before(async () => {
    app = await createApp();
    await app.migrate('acme');
  });

  after(() => app.stop());

  it('leaves out what a person should do', () => {
    assert.deepEqual(
      app.mcpTools.map(({ name }) => name),
      [
        'tenants_list',
        'tenants_get',
        'tenants_check_health',
        'tenants_create',
        'tenants_retry',
        'tenants_update_hostnames',
        'tenants_pause',
        'tenants_resume',
        'tenants_restore',
      ]
    );
  });

  it('only uses permissions that exist in the admin panel', () => {
    const existing = app.actions.map(({ uid }) => `plugin::strapi-tenanted.${uid}`);
    for (const { name, auth } of app.mcpTools) {
      assert.equal(auth.policies.length, 1, name);
      assert.ok(existing.includes(auth.policies[0].action), name);
    }
  });

  it('refuses every tool outside the control database', async () => {
    const context = { user: { id: 1 } };
    for (const { name, createHandler } of app.mcpTools) {
      const call = async () => createHandler(app.strapi, context)({ args: { id: 'globex' } });
      const refused = {
        name: 'ForbiddenError',
        message: /only be managed on the control hostname/,
      };
      await assert.rejects(app.tenancy.run('acme', call), refused, name);
      await assert.rejects(call(), refused, name);
    }
    assert.ok((await app.rows('tenant')).every(({ state }) => state === 'ready'));
  });

  it('refuses what involves secrets, and says where it belongs', () => {
    const { resolveInputSchema } = app.mcpTools.find(({ name }) => name === 'tenants_create')!;
    const schema = resolveInputSchema();
    const valid = { id: 'initech', hostname: 'cms.initech.test' };
    assert.ok(schema.safeParse(valid).success);
    for (const [key, value] of [
      ['admin', { email: 'a@example.test' }],
      ['connection', { password: 'secret' }],
      ['storage', { bucket: 'a' }],
    ] as const) {
      const { error } = schema.safeParse({ ...valid, [key]: value });
      assert.match(error.issues[0].message, /passwords and sign-in links.*HTTP API/, key);
    }
    for (const id of ['Acme', 'cms.acme.test', 'a'.repeat(25), '']) {
      assert.ok(!schema.safeParse({ ...valid, id }).success, id);
    }
  });
});
