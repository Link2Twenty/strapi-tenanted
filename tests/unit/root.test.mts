import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';

import { createApp } from '../helpers/app.mts';
import type { App } from '../helpers/app.mts';

const OPEN = { action: 'plugin::strapi-tenanted.tenants.open' };
const HOUR = 60 * 60_000;

describe('The root user', () => {
  let app: App;
  let ann: { id: string; email: string };
  let bob: { id: string; email: string };

  const users = () => app.strapi.db.query('admin::user');
  const sessions = () => app.strapi.db.query('admin::session');
  const inControl = (callback: () => any) => app.tenancy.runInControlDatabase(callback);
  const atAcme = (callback: () => any) => app.tenancy.run('acme', callback);

  // What opening a tenant leaves in its database
  const openAcme = ({ id }: { id: string }, sessionId: string) =>
    atAcme(async () => {
      const { metadata, endsAt } = app.rootService.describeSession(String(id));
      const data = { deviceId: `${sessionId} device`, metadata, absoluteExpiresAt: endsAt };
      await sessions().create({ data: { sessionId, ...data } });
      // Strapi has replaced it once
      await sessions().create({ data: { sessionId: `${sessionId}, renewed`, ...data } });
    });
  const isActive = (sessionId: string) =>
    atAcme(() => app.strapi.sessionManager('admin').isSessionActive(sessionId));

  beforeEach(async () => {
    app = await createApp();
    await Promise.all(['acme', 'globex'].map(app.migrate));
    [ann, bob] = await inControl(() =>
      Promise.all(
        ['ann', 'bob'].map((name) =>
          users().create({ data: { email: `${name}@root.test`, isActive: true } })
        )
      )
    );
    Object.assign(app.permissions, { [ann.id]: [OPEN], [bob.id]: [OPEN] });
  });

  afterEach(async () => {
    mock.restoreAll();
    await app.stop();
  });

  describe('signed in to a tenant', () => {
    beforeEach(async () => {
      await openAcme(ann, 'ann');
      await openAcme(bob, 'bob');
      await atAcme(() => sessions().create({ data: { sessionId: 'tenant admin' } }));
    });

    const changes = {
      'is turned off': () => users().update({ where: { id: ann.id }, data: { isActive: false } }),
      'is blocked': () => users().update({ where: { id: ann.id }, data: { blocked: true } }),
      'is removed': () => users().delete({ where: { id: ann.id } }),
      "can't open tenants any more": async () => {
        app.permissions[ann.id] = [{ action: 'plugin::strapi-tenanted.tenants.read' }];
      },
    };
    for (const [name, change] of Object.entries(changes)) {
      it(`has to leave as soon as they ${name.replace(/^is /, 'are ')}`, async () => {
        assert.equal(await isActive('ann'), true);
        await inControl(change);

        assert.equal(await isActive('ann'), false);
        // Not just this time, and not only the token that was used
        const left = await atAcme(() => sessions().findMany());
        assert.deepEqual(left.map(({ sessionId }: { sessionId: string }) => sessionId).sort(), [
          'bob',
          'bob, renewed',
          'tenant admin',
        ]);
        assert.equal(await isActive('bob'), true);
        assert.equal(await isActive('tenant admin'), true);
      });
    }

    it('does not get a new token either', async () => {
      const getToken = (sessionId: string) =>
        atAcme(() => app.strapi.sessionManager('admin').generateAccessToken(sessionId));
      await inControl(changes['is turned off']);

      assert.deepEqual(await getToken('ann, renewed'), { error: 'invalid_refresh_token' });
      assert.deepEqual(await getToken('bob'), { token: 'access to bob' });
      assert.deepEqual(await getToken('tenant admin'), { token: 'access to tenant admin' });
    });

    it('has to open the tenant again after a few hours', async () => {
      const start = Date.now();
      mock.timers.enable({ apis: ['Date'], now: start + 4 * HOUR - 5000 });
      assert.equal(await isActive('ann'), true);
      mock.timers.setTime(start + 4 * HOUR + 5000);
      assert.equal(await isActive('ann'), false);
      assert.equal(await isActive('tenant admin'), true);
      mock.timers.reset();
    });
  });

  it('is not told to use the page that is turned off when there is no user yet', (t) => {
    const print = t.mock.method(console, 'log', () => {});
    app.strapi.startupLogger.logFirstStartupMessage();
    const [text] = print.mock.calls.map((call) => call.arguments[0]);
    assert.match(text, /STRAPI_TENANT=control npx strapi admin:create-user/);
  });

  it('gets a ticket that works once, for one tenant, for 30 seconds', async (t) => {
    const { createTicket, redeemTicket } = app.rootService;
    const ticket = await createTicket('acme', ann);
    assert.ok(!JSON.stringify(await app.rows('ticket')).includes(ticket));

    assert.equal(await redeemTicket(ticket, 'globex'), undefined);
    assert.equal(await redeemTicket('wrong', 'acme'), undefined);
    const results = await Promise.all([1, 2, 3].map(() => redeemTicket(ticket, 'acme')));
    assert.deepEqual(results.filter(Boolean), [{ userId: String(ann.id), email: ann.email }]);

    const old = await createTicket('acme', ann);
    const later = Date.now() + 31_000;
    t.mock.timers.enable({ apis: ['Date'], now: later });
    assert.equal(await redeemTicket(old, 'acme'), undefined);
  });

  it("can't use a ticket after they were turned off", async () => {
    const ticket = await app.rootService.createTicket('acme', ann);
    await inControl(() => users().update({ where: { id: ann.id }, data: { isActive: false } }));
    assert.equal(await app.rootService.redeemTicket(ticket, 'acme'), undefined);
  });
});
