import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { hostOf, startPlayground } from '../helpers/playground.mts';
import type { Playground } from '../helpers/playground.mts';

const COURSE = 'api::course.course';

// What a customer's own Strapi had in its .env file before they moved
const OLD = { salt: 'salt-of-their-old-strapi', jwtSecret: 'users-secret-of-their-old-strapi' };

const signToken = (id: string, secret: string) => {
  const now = Math.floor(Date.now() / 1000);
  const data = [
    { alg: 'HS256', typ: 'JWT' },
    { id, iat: now, exp: now + 60 },
  ]
    .map((part) => Buffer.from(JSON.stringify(part)).toString('base64url'))
    .join('.');
  return `${data}.${crypto.createHmac('sha256', secret).update(data).digest('base64url')}`;
};

describe("Tenants' own settings in the playground", () => {
  let app: Playground;

  // Adds what would already be in the database of a customer who moves
  const addOldAccounts = (tenant: string) =>
    app.tenancy.run(tenant, async () => {
      const accessKey = crypto.randomBytes(32).toString('hex');
      const hash = crypto.createHmac('sha512', OLD.salt).update(accessKey).digest('hex');
      await app.strapi.db.query('admin::api-token').create({
        data: { name: 'Website', description: '', type: 'full-access', accessKey: hash },
      });
      const user = await app.strapi.db.query('plugin::users-permissions.user').create({
        data: { username: 'visitor', email: `visitor@${tenant}.test`, confirmed: true, role: 1 },
      });
      return { accessKey, visitor: signToken(user.id, OLD.jwtSecret) };
    });

  const update = (id: string, body: unknown) =>
    app.requestControl(`/api/strapi-tenanted/tenants/${id}`, {
      method: 'PUT',
      token: app.apiToken,
      body,
    });

  before(async () => {
    app = await startPlayground({
      settings: {
        SEPARATE_MEMORY: 'api::course',
        DIARY: 'true',
        BACKGROUND_WORK: JSON.stringify({
          'api::topic.topic': ['create'],
          'plugin::diary': true,
        }),
      },
    });
    await Promise.all([
      app.createTenant('acme', {
        config: {
          admin: { apiToken: { salt: OLD.salt } },
          'plugin::users-permissions': { jwtSecret: OLD.jwtSecret },
          'plugin::email': { settings: { defaultFrom: 'hello@acme.test' } },
        },
      }),
      app.createTenant('globex'),
    ]);
  });

  after(() => app?.stop());

  it('keep the API tokens and visitors of a customer who moved signed in', async () => {
    for (const [tenant, status] of [
      ['acme', 200],
      ['globex', 401],
    ] as const) {
      const { accessKey, visitor } = await addOldAccounts(tenant);
      await app.allowPublic(tenant, 'plugin::users-permissions.user.me');

      const courses = await app.request(tenant, '/api/courses', { token: accessKey });
      assert.equal(courses.status, status, `API token at ${tenant}`);
      const me = await app.request(tenant, '/api/users/me', { token: visitor });
      assert.equal(me.status, status, `Visitor at ${tenant}`);
    }

    // New ones work too
    const token = await app.createApiToken('acme');
    assert.equal((await app.request('acme', '/api/courses', { token })).status, 200);
  });

  it('are never sent back', async () => {
    const { json } = await app.requestControl('/api/strapi-tenanted/tenants/acme', {
      token: app.apiToken,
    });
    assert.deepEqual(json.data.configPaths, [
      'admin.apiToken.salt',
      'plugin::email.settings.defaultFrom',
      'plugin::users-permissions.jwtSecret',
    ]);
    assert.ok(!JSON.stringify(json).includes(OLD.salt));

    const taken = await app.postTenant({
      id: 'initech',
      hostname: hostOf('initech'),
      config: { 'plugin::users-permissions': { jwtSecret: OLD.jwtSecret } },
    });
    assert.equal(taken.status, 409);
    assert.ok(!JSON.stringify(taken.json).includes(OLD.jwtSecret));
  });

  it('have an encryption key that only works for them', async () => {
    const { encrypt, decrypt } = app.strapi.service('admin::encryption') as any;
    const encrypted = app.tenancy.run('globex', () => encrypt('token'));
    const decryptAt = (id: string, value: string) => app.tenancy.run(id, () => decrypt(value));
    assert.equal(decryptAt('globex', encrypted), 'token');
    assert.equal(decryptAt('acme', encrypted), null);

    // Someone who got to see the control database, and has a database server of their own
    const { connection } = app.tenancy.run('acme', () => app.tenancy.current()!);
    assert.equal(decryptAt('globex', connection!), null);
    assert.ok(app.tenancy.runInControlDatabase(() => decrypt(connection)));
  });

  it('are all kept when they are changed at the same time', async () => {
    // Several times, because they have to overlap in the database as well
    for (const round of ['a', 'b', 'c', 'd', 'e']) {
      const replyTo = `${round}@globex.test`;
      const answers = await Promise.all([
        update('globex', { associatedHostnames: [`${round}.globex.test`] }),
        update('globex', {
          config: { 'plugin::email': { settings: { defaultReplyTo: replyTo } } },
        }),
        update('globex', { config: { admin: { apiToken: { salt: round } } } }),
      ]);
      assert.deepEqual(
        answers.map(({ status }) => status),
        [200, 200, 200]
      );
      const saved = app.tenancy.run('globex', () => [
        app.tenancy.current()!.associatedHostnames,
        app.strapi.config.get('plugin::email.settings.defaultReplyTo'),
        app.strapi.config.get('admin.apiToken.salt'),
      ]);
      assert.deepEqual(saved, [[`${round}.globex.test`], replyTo, round]);
    }
    const shared = { 'plugin::email': null, admin: null };
    assert.equal((await update('globex', { associatedHostnames: [], config: shared })).status, 200);
  });

  it('decide who emails come from, and can change while Strapi is running', async () => {
    const send = async (tenant: string) => {
      const result = await app.tenancy.run(tenant, () =>
        app.strapi.plugin('email').service('email').send({ to: 'x@example.com', text: 'Hi' })
      );
      return JSON.parse(result.message).from.address;
    };
    assert.equal(await send('acme'), 'hello@acme.test');
    assert.equal(await send('globex'), 'app@example.com');

    const { status, json } = await update('globex', {
      config: { 'plugin::email': { settings: { defaultFrom: 'hello@globex.test' } } },
    });
    assert.equal(status, 200, JSON.stringify(json));
    assert.equal(await send('globex'), 'hello@globex.test');
    assert.equal(await send('acme'), 'hello@acme.test');

    const removed = await update('globex', { config: { 'plugin::email': null } });
    assert.deepEqual(removed.json.data.configPaths, []);
    assert.equal(await send('globex'), 'app@example.com');
  });

  describe('in a service that remembers things', () => {
    // Acme has a sender of their own, and always goes first
    const readMemos = async (uid: string) => {
      const seen: Record<string, unknown[]> = {};
      for (const tenant of ['acme', 'globex']) {
        await app.handleRequest(tenant, async () => {
          const memo = app.strapi.service(uid as 'api::course.memo') as any;
          seen[tenant] = [memo.getSender(), await memo.getFirstTitle()];
        });
      }
      return seen;
    };

    before(async () => {
      for (const tenant of ['acme', 'globex']) {
        await app.allowPublic(tenant, `${COURSE}.find`);
        await app.tenancy.run(tenant, () =>
          app.strapi
            .documents(COURSE)
            .create({ data: { title: `${tenant} memo` }, status: 'published' })
        );
      }
    });

    after(async () => {
      for (const tenant of ['acme', 'globex']) {
        await app.tenancy.run(tenant, () => app.strapi.db.query(COURSE).deleteMany({}));
      }
    });

    it('never belong to whichever tenant used it first', async () => {
      const { acme, globex } = await readMemos('api::topic.memo');
      assert.deepEqual([acme[0], globex[0]], ['app@example.com', 'app@example.com']);
      // Why there is a setting for this
      assert.equal(globex[1], 'acme memo');
    });

    it('are the own ones of each tenant with "separateMemory"', async () => {
      assert.deepEqual(await readMemos('api::course.memo'), {
        acme: ['hello@acme.test', 'acme memo'],
        globex: ['app@example.com', 'globex memo'],
      });
    });

    it('still get their content from the controllers of such an API', async () => {
      for (const tenant of ['acme', 'globex', 'acme']) {
        const { json } = await app.request(tenant, '/api/courses');
        assert.deepEqual(
          json.data.map(({ title }: { title: string }) => title),
          [`${tenant} memo`]
        );
      }
    });
  });

  describe('work that goes on after a request', () => {
    it("is refused in a queue that another tenant's request started", async () => {
      const queue: (() => Promise<unknown>)[] = [];
      const errors: Error[] = [];
      let timer;
      const enqueue = (job: () => Promise<unknown>) => {
        queue.push(job);
        timer ??= setInterval(
          () =>
            queue
              .shift()?.()
              .catch((error: Error) => errors.push(error)),
          5
        );
      };
      const { bind } = app.tenancy;
      const save = (title: string) => app.strapi.documents(COURSE).create({ data: { title } });

      await app.handleRequest('acme', () => enqueue(async () => {}));
      await app.handleRequest('globex', () => enqueue(() => save('Lost')));
      await app.handleRequest('globex', () => enqueue(bind(() => save('Bound'))));
      while (queue.length > 0) await sleep(5);
      await sleep(100);
      clearInterval(timer);

      assert.deepEqual(
        errors.map(({ name }) => name),
        ['TenantEndedError']
      );
      const titlesAt = (tenant: string) =>
        app.tenancy.run(tenant, async () =>
          (await app.strapi.documents(COURSE).findMany()).map(({ title }) => title)
        );
      assert.deepEqual(await titlesAt('acme'), []);
      assert.deepEqual(await titlesAt('globex'), ['Bound']);
    });

    it('is finished if it is in "backgroundWork"', async () => {
      const service = app.strapi.service('api::topic.topic');
      for (const tenant of ['acme', 'globex']) {
        await app.handleRequest(tenant, () => {
          void sleep(20).then(() => service.create({ data: { name: `Late at ${tenant}` } }));
        });
      }
      for (const tenant of ['acme', 'globex']) {
        const names = () =>
          app.tenancy.run(tenant, async () =>
            (await app.strapi.db.query('api::topic.topic').findMany()).map(({ name }) => name)
          );
        for (let tries = 0; (await names()).length === 0; tries += 1) {
          assert.ok(tries < 100, `Nothing was saved at ${tenant}`);
          await sleep(20);
        }
        assert.deepEqual(await names(), [`Late at ${tenant}`]);
      }
    });

    it('is finished for a whole plugin in "backgroundWork", however it started', async () => {
      const PAGE = 'plugin::diary.page';
      const { late, writeLater } = app.strapi.plugin('diary').service('log') as any;
      const expected = [
        'document service',
        'event',
        'lifecycle of a class',
        'middleware',
        'route',
        'service',
      ];
      late.isOn = true;
      try {
        // At the same time, because that is when they could get mixed up
        await Promise.all(
          ['acme', 'globex'].map(async (tenant) => {
            assert.equal((await app.request(tenant, '/api/diary/pages')).status, 200);
            await app.handleRequest(tenant, async () => {
              writeLater('service');
              await app.strapi.documents(COURSE).create({ data: { title: 'For the diary' } });
            });
          })
        );
        await sleep(500);
      } finally {
        late.isOn = false;
      }
      assert.deepEqual(late.errors, []);
      for (const tenant of ['acme', 'globex']) {
        await app.tenancy.run(tenant, async () => {
          const pages = await app.strapi.db.query(PAGE).findMany();
          assert.deepEqual(pages.map(({ text }) => text).sort(), expected, tenant);
          await app.strapi.db.query(COURSE).deleteMany({});
        });
      }
    });

    it('is finished when Strapi started it', async () => {
      const email = await app.createAdmin('acme');
      const { status } = await app.request('acme', '/admin/forgot-password', {
        method: 'POST',
        body: { email },
      });
      assert.equal(status, 204);

      const findToken = async () => {
        const user = await app.tenancy.run('acme', () =>
          app.strapi.db.query('admin::user').findOne({ where: { email } })
        );
        return user.resetPasswordToken;
      };
      for (let tries = 0; !(await findToken()); tries += 1) {
        assert.ok(tries < 100, 'The email was never sent');
        await sleep(20);
      }
    });

    it('can still save a failed login, which Strapi reports after it has answered', async () => {
      const email = 'someone@example.com';
      const seen: unknown[] = [];
      // Like the audit log, which is only there with a license
      const unsubscribe = app.strapi.eventHub.subscribe(async (event, { user } = {}) => {
        if (event !== 'admin.auth.error') return;
        const find = app.strapi.db.query('admin::user').findOne({ where: { id: user?.id } });
        seen.push([app.tenancy.current()?.id, (await find.catch((error) => error)).email]);
      });
      try {
        for (const tenant of ['acme', 'globex']) {
          await app.tenancy.run(tenant, () =>
            app.strapi.service('admin::user').create({ email, isActive: true, roles: [] })
          );
          const { status } = await app.login(tenant, email);
          assert.equal(status, 400);
        }
        for (let tries = 0; seen.length < 2; tries += 1) {
          assert.ok(tries < 100, `Only saw ${JSON.stringify(seen)}`);
          await sleep(20);
        }
        assert.deepEqual(seen.sort(), [
          ['acme', email],
          ['globex', email],
        ]);
      } finally {
        unsubscribe();
      }
    });

    it('does not stop Strapi when nobody handles its errors', async () => {
      // The test runner would otherwise fail this test for it
      const others = process.listeners('unhandledRejection');
      const [ours] = others.filter((listener) => String(listener).includes('strapi-tenanted'));
      process.removeAllListeners('unhandledRejection');
      process.on('unhandledRejection', ours);
      app.logged.length = 0;
      try {
        await app.handleRequest('acme', () => {
          void sleep(20).then(() => app.strapi.documents(COURSE).findMany());
        });
        await sleep(60);
      } finally {
        process.removeAllListeners('unhandledRejection');
        for (const listener of others) process.on('unhandledRejection', listener);
      }

      const entry = app.logged.find(({ message }) => message.includes('Nothing handled'));
      assert.match(entry!.message, /^\[acme\] .*Refused to use the tenant "acme"/);
      assert.equal((await app.request('acme', '/_health')).status, 204);
    });
  });

  it('says in the log which tenant a request was for', async () => {
    app.logged.length = 0;
    await app.request('globex', '/api/courses');
    const entry = app.logged.find(({ message }) => message.includes('GET /api/courses'));
    assert.match(entry!.message, /^\[globex\] GET \/api\/courses \(\d+ ms\)/);
    assert.equal(entry!.tenant, 'globex');
  });
});
