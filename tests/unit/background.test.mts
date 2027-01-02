import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { after, before, beforeEach, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

import { createApp, hostOf } from '../helpers/app.mts';
import type { App, AppOptions } from '../helpers/app.mts';

const isOver = { name: 'TenantEndedError' };

type Job = () => Promise<unknown>;

describe('Work after a request', () => {
  let app: App;
  let errors: Error[];

  before(async () => {
    app = await createApp();
    await Promise.all(['acme', 'globex'].map(app.migrate));
  });

  beforeEach(async () => {
    errors = [];
    for (const id of ['acme', 'globex']) {
      await app.tenancy.run(id, () => app.strapi.db.query('api::course.course').deleteMany({}));
    }
  });

  after(() => app.stop());

  const save = (title: string) => app.courses().create({ data: { title } });
  const titlesAt = (id: string) =>
    app.tenancy.run(id, async () => (await app.courses().findMany()).map(({ title }) => title));

  it('refuses to use the wrong tenant in a queue that one of them happened to start', async () => {
    // Common in apps: the first job starts the timer, and the timer keeps that request's tenant
    const queue: Job[] = [];
    let timer;
    const enqueue = (job: Job) => {
      queue.push(job);
      timer ??= setInterval(async () => {
        const next = queue.shift();
        if (next) await next().catch((error: Error) => errors.push(error));
      }, 5);
    };

    await app.request(hostOf('acme'), '/', async () => enqueue(() => save('From Acme')));
    await app.request(hostOf('globex'), '/', async () => enqueue(() => save('From Globex')));
    for (let tries = 0; errors.length < 2 && tries < 500; tries += 1) await sleep(10);
    clearInterval(timer);

    assert.deepEqual(await titlesAt('acme'), []);
    assert.deepEqual(await titlesAt('globex'), []);
    assert.deepEqual(
      errors.map(({ name }: { name: string }) => name),
      ['TenantEndedError', 'TenantEndedError']
    );
    assert.match(errors[1].message, /bind\(callback\)/);
  });

  it('does the work for the right tenant if each piece is bound to one', async () => {
    const { bind, run } = app.tenancy;
    const saveForAcme = await run('acme', async () => bind((title: string) => save(title)));
    const saveForGlobex = await run('globex', async () => bind((title: string) => save(title)));

    // Even while working for someone else, in a transaction of theirs that fails
    await assert.rejects(
      run('acme', () =>
        app.strapi.db.transaction(async () => {
          await saveForGlobex('From Globex');
          await save('Undone');
          throw new Error('Undo');
        })
      ),
      /Undo/
    );
    await saveForAcme('From Acme');
    assert.deepEqual(await titlesAt('acme'), ['From Acme']);
    assert.deepEqual(await titlesAt('globex'), ['From Globex']);
  });

  it('only binds where there is a tenant', async () => {
    assert.throws(() => app.tenancy.bind(() => {}), { name: 'TenantRequiredError' });

    let late: Promise<unknown>;
    await app.tenancy.run('acme', async () => {
      late = sleep(5).then(() => app.tenancy.bind(() => {}));
    });
    await assert.rejects(late!, isOver);
  });

  it('waits until the answer has been sent', async () => {
    const res = Object.assign(new EventEmitter(), { closed: false });
    let countLater;
    const next = async () => {
      // Like a stream that is still sending
      const inRequest = AsyncLocalStorage.snapshot();
      countLater = () => inRequest(async () => app.courses().count());
    };

    await app.request(hostOf('acme'), '/', next, { ctx: { res } });
    assert.equal(await countLater!(), 0);
    res.emit('close');
    await assert.rejects(countLater!(), isOver);
  });

  it('covers files, email and control hostnames as well', async () => {
    for (const use of [
      () => app.getProvider().uploadStream,
      () => app.strapi.plugin('email').provider.send,
    ]) {
      let late: Promise<unknown>;
      await app.tenancy.run('acme', async () => {
        late = sleep(5).then(use);
      });
      await assert.rejects(late!, isOver);
    }

    let late: Promise<unknown>;
    await app.tenancy.runInControlDatabase(async () => {
      late = sleep(5).then(() => app.courses().count());
    });
    await assert.rejects(late!, /Refused to use the control database/);
  });

  it('does not end the work around it, or a query that runs later', async () => {
    await app.tenancy.run('acme', async () => {
      let inner;
      app.tenancy.run('acme', () => {
        inner = sleep(5).then(() => save('Inner'));
      });
      await inner;
      await save('Outer');
    });
    assert.deepEqual(await titlesAt('acme'), ['Inner', 'Outer']);

    // Knex only runs a query when someone waits for it
    const query = app.tenancy.run('acme', () => app.strapi.db.connection('courses').count());
    assert.equal(Object.values((await query)[0])[0], 2);
  });

  describe('that Strapi started itself', () => {
    it('finishes a transaction and its hooks', async () => {
      let work;
      await app.tenancy.run('acme', async () => {
        work = new Promise((resolve, reject) => {
          app.strapi.db
            .transaction(async ({ onCommit }) => {
              onCommit(async () => {
                await sleep(5);
                await save('Hook').then(resolve, reject);
              });
              await sleep(5);
              await save('Transaction');
            })
            .catch(reject);
        });
      });
      await work;
      assert.deepEqual(await titlesAt('acme'), ['Transaction', 'Hook']);
    });

    it('finishes what listens to events, and emails for a new password', async () => {
      let resolveBoth: (value?: unknown) => void;
      const both = new Promise((resolve) => (resolveBoth = resolve));
      const finished = [];
      const finish = async (title: string) => {
        await sleep(5);
        await save(title);
        if (finished.push(title) === 2) resolveBoth();
      };
      app.strapi.eventHub.subscribe((event): any => event === 'test' && finish('Event'));

      await app.tenancy.run('acme', async () => {
        void app.strapi.eventHub.emit('test');
        void app.adminAuth.forgotPassword(() => finish('Password'));
      });
      await both;
      assert.deepEqual((await titlesAt('acme')).sort(), ['Event', 'Password']);
    });

    it('knows whose a failed login was after the answer, but no other event', async () => {
      const seen: unknown[] = [];
      app.strapi.eventHub.subscribe(async (event) => {
        if (event !== 'admin.auth.error' && event !== 'late') return;
        const users = () => app.strapi.db.query('admin::user').count();
        const result = await users().catch(({ name }) => name);
        seen.push([event, app.tenancy.current()?.id ?? 'control', result]);
      });
      const emitLate = async () => {
        await sleep(5);
        await app.strapi.eventHub.emit('admin.auth.error');
        await app.strapi.eventHub.emit('late');
      };

      for (const host of [hostOf('acme'), 'root.example.test']) {
        let work;
        await app.request(host, '/admin/login', async () => {
          work = emitLate();
        });
        await work;
      }
      assert.deepEqual(seen, [
        ['admin.auth.error', 'acme', 0],
        ['late', 'acme', 'TenantEndedError'],
        ['admin.auth.error', 'control', 0],
        ['late', 'control', 'TenantEndedError'],
      ]);
    });
  });

  it('logs errors that nobody handled, instead of stopping for every tenant', async () => {
    // In another process, because the test runner handles them here
    const script = `
      import { createApp } from ${JSON.stringify(import.meta.resolve('../helpers/app.mts'))};
      const app = await createApp();
      app.logged.length = 0;
      app.tenancy.run('acme', () => void Promise.reject(new Error('Forgotten')));
      await new Promise((resolve) => setTimeout(resolve, 5));
      console.log(JSON.stringify(app.logged));
      await app.stop();
      Promise.reject(new Error('Not our business'));
    `;
    const { stdout, stderr, code } = await promisify(execFile)(process.execPath, [
      '--input-type=module',
      '--eval',
      script,
    ]).catch((error) => error);

    const [{ level, message }] = JSON.parse(stdout);
    assert.equal(level, 'error');
    assert.match(message, /^\[acme\] \[strapi-tenanted\] Nothing handled this error: .*Forgotten/);
    // Once Strapi has stopped, Node.js does what it normally does
    assert.equal(code, 1);
    assert.match(stderr, /Not our business/);
  });
});

describe('Work of a plugin that nobody waits for', () => {
  const createServices = () => ({
    log: ({ strapi }: { strapi: any }) => {
      const save = (title: string) =>
        strapi.db.query('api::course.course').create({ data: { title }, select: ['title'] });
      const saveLater = (title: string) => {
        setTimeout(() => void save(title), 5);
      };
      return { create: save, other: save, saveLater };
    },
  });
  const createPluginApp = (backgroundWork?: AppOptions['backgroundWork'], options?: AppOptions) =>
    createApp({
      modules: { 'plugin::log': { services: createServices() } },
      backgroundWork,
      ...options,
    });

  for (const separateMemory of [[], ['plugin::log']]) {
    const suffix = separateMemory.length > 0 ? ', also with separate memory' : '';

    it(`is finished if its method is in "backgroundWork"${suffix}`, async () => {
      const app = await createPluginApp({ 'plugin::log.log': ['create'] }, { separateMemory });
      try {
        await Promise.all(['acme', 'globex'].map(app.migrate));
        const service = app.strapi.service('plugin::log.log');
        const results: unknown[] = [];
        for (const id of ['acme', 'globex']) {
          await app.request(hostOf(id), '/', async () => {
            for (const name of ['create', 'other']) {
              void sleep(5)
                .then(() => service[name](`${name} at ${id}`))
                .then(
                  () => results.push('saved'),
                  (error) => results.push(error.name)
                );
            }
          });
        }
        await sleep(60);

        assert.deepEqual(results.sort(), [
          'TenantEndedError',
          'TenantEndedError',
          'saved',
          'saved',
        ]);
        for (const id of ['acme', 'globex']) {
          const courses = await app.tenancy.run(id, () => app.courses().findMany());
          assert.deepEqual(
            courses.map(({ title }) => title),
            [`create at ${id}`]
          );
        }
      } finally {
        await app.stop();
      }
    });
  }

  it('is refused for a whole plugin where that would do nothing, or only half', async () => {
    const plugins = ['early', 'strapi-tenanted', 'log', 'upload'];
    for (const [name, message] of [
      ['lgo', /no such plugin/],
      ['upload', /List the methods/],
      ['early', /Put strapi-tenanted first/],
    ] as const) {
      await assert.rejects(createPluginApp({ [`plugin::${name}`]: true }, { plugins }), message);
    }
  });

  for (const separateMemory of [[], ['plugin::log']]) {
    const suffix = separateMemory.length > 0 ? ', also with separate memory' : '';

    it(`is finished if the whole plugin is allowed, but not for its caller${suffix}`, async () => {
      const app = await createPluginApp({ 'plugin::log': true }, { separateMemory });
      try {
        await Promise.all(['acme', 'globex'].map(app.migrate));
        // Looked up once and kept, like plugins do
        const service = app.strapi.service('plugin::log.log');
        assert.equal(app.strapi.service('plugin::log.log'), service);
        const errors: string[] = [];
        for (const id of ['acme', 'globex']) {
          await app.request(hostOf(id), '/', async () => {
            service.saveLater(`later at ${id}`);
            void sleep(5)
              .then(() => app.courses().create({ data: { title: 'of the app itself' } }))
              .catch((error) => errors.push(error.name));
          });
        }
        await sleep(60);

        assert.deepEqual(errors, ['TenantEndedError', 'TenantEndedError']);
        for (const id of ['acme', 'globex']) {
          const courses = await app.tenancy.run(id, () => app.courses().findMany());
          assert.deepEqual(
            courses.map(({ title }) => title),
            [`later at ${id}`]
          );
        }
      } finally {
        await app.stop();
      }
    });
  }

  it('stops when the tenant is removed', async () => {
    const app = await createPluginApp({ 'plugin::log': true });
    try {
      await app.migrate('acme');
      let late!: Promise<unknown>;
      await app.request(hostOf('acme'), '/', async () => {
        app.tenancy.keepOpen(() => {
          late = sleep(20).then(() => app.courses().count());
        });
      });
      // Another tenant can have the same id by then
      const { get } = app.registry;
      app.registry.get = (id) => ({ ...get(id)!, uid: 'another' });
      await assert.rejects(late, /was removed/);
    } finally {
      await app.stop();
    }
  });

  it('has to exist, so that a typing mistake is noticed', async () => {
    for (const [uid, name] of [
      ['plugin::log.log', 'craete'],
      ['plugin::log.lgo', 'create'],
    ]) {
      await assert.rejects(
        createPluginApp({ [uid]: [name] }),
        new RegExp(`can't find "${name}" in "${uid}" from "backgroundWork"`)
      );
    }
  });
});

describe('Work that is still going when Strapi stops', () => {
  it('fails right away, because a closing database can keep it waiting for a minute', async () => {
    const app = await createApp();
    await app.migrate('acme');
    const count = () => app.tenancy.run('acme', () => app.courses().count());
    await count();

    const closing = app.tenancy.close();
    await assert.rejects(count(), /Strapi is stopping/);
    await closing;
    await app.stop();
  });
});

describe('Work in a process for a single tenant', () => {
  it('can go on for as long as it likes', async () => {
    const app = await createApp({ pinned: 'acme' });
    await app.migrate('acme');
    try {
      let late: Promise<unknown>;
      await app.tenancy.run('acme', async () => {
        late = sleep(5).then(() => app.courses().count());
      });
      assert.equal(await late!, 0);
    } finally {
      await app.stop();
    }
  });
});
