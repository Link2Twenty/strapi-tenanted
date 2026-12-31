import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { createApp } from '../helpers/app.mts';
import type { App, AppOptions } from '../helpers/app.mts';

const MEMO = 'plugin::memo';
const TENANTS = ['acme', 'globex'];

/** Remembers things in the ways that plugins do */
const createServices = () => ({
  // In a variable
  settings: () => {
    let cached;
    return {
      async get(load: () => Promise<unknown>) {
        cached ??= await load();
        return cached;
      },
    };
  },
  // In a property, and in a private field of a class
  counter: () =>
    new (class Counter {
      #total = 0;

      last: string | null = null;

      add(name: string) {
        this.#total += 1;
        this.last = name;
        return this.#total;
      }
    })(),
  // As a single function
  next: () => {
    let value = 0;
    return () => (value += 1);
  },
  // By reading a setting once
  color: ({ strapi }: { strapi: any }) => {
    const { color } = strapi.config.get('custom');
    return { read: () => color };
  },
  // Uses another service that it looked up once
  report: ({ strapi }: { strapi: any }) => {
    const counter = strapi.get('services').get(`${MEMO}.counter`);
    return { add: (name: string) => counter.add(name) };
  },
  // Not made by a function, so there is only one
  plain: { greet: (name: string) => `Hello ${name}` },
});

const createControllers = () => ({
  visits: () => {
    let visits = 0;
    return { find: () => (visits += 1) };
  },
});

describe('Memory of services', () => {
  const createMemoApp = (options?: AppOptions) =>
    createApp({
      modules: { [MEMO]: { services: createServices(), controllers: createControllers() } },
      ...options,
    });
  const serviceOf = (app: App, name: string) => app.strapi.get('services').get(`${MEMO}.${name}`);

  // Gives a tenant a setting of their own
  const setColor = (app: App, id: string, color: string) => {
    app.registry.get(id)!.config = app.strapi
      .service('admin::encryption')
      .encrypt(JSON.stringify({ custom: { color } }));
  };
  const readColors = (app: App) =>
    TENANTS.map((id) => app.tenancy.run(id, () => serviceOf(app, 'color').read()));

  describe('by default', () => {
    let app: App;

    before(async () => {
      app = await createMemoApp();
    });

    after(() => app.stop());

    it('is shared, like in every Strapi project', () => {
      const totals = TENANTS.map((id) =>
        app.tenancy.run(id, () => serviceOf(app, 'counter').add(id))
      );
      assert.deepEqual(totals, [1, 2]);
    });

    it('never starts with something of the tenant that used the service first', () => {
      setColor(app, 'acme', 'red');
      assert.deepEqual(readColors(app), ['blue', 'blue']);
    });

    it('can be created in a transaction, and stops with what it starts then', async () => {
      let useLater: Promise<unknown>;
      app.strapi.get('services').add('plugin::late', {
        timer: () => {
          useLater = new Promise((resolve) => {
            setTimeout(() => resolve(app.courses().count()), 5);
          });
          return { ok: true };
        },
      });
      await app.migrate('acme');
      await app.tenancy.run('acme', () =>
        app.strapi.db.transaction(async () => {
          assert.ok(app.strapi.get('services').get('plugin::late.timer').ok);
        })
      );
      await assert.rejects(useLater!, { name: 'TenantEndedError' });
    });
  });

  describe('of the plugins in "separateMemory"', () => {
    let app: App;
    let held: any;

    const read = (id: string, callback: () => any) => app.tenancy.run(id, callback);

    before(async () => {
      app = await createMemoApp({ load: false, separateMemory: [MEMO] });
      // Like a plugin that looks its services up once, while Strapi starts
      held = { counter: serviceOf(app, 'counter'), next: serviceOf(app, 'next') };
      held.add = held.counter.add;
      app.strapi.isLoaded = true;
    });

    after(() => app.stop());

    it('is forgotten when a tenant gets another database', async () => {
      const get = (name: string) => serviceOf(app, 'settings').get(async () => name);
      const tenant = app.registry.get('acme')!;
      const { connection } = tenant;
      assert.equal(await read('acme', () => get('old')), 'old');
      tenant.connection = `${connection} `;
      assert.equal(await read('acme', () => get('new')), 'new');
      // Also gives the other tests a new start
      tenant.connection = connection;
    });

    it('is different for each tenant, and for the control database', async () => {
      const get = (name: string) => serviceOf(app, 'settings').get(async () => name);
      for (const id of TENANTS) assert.equal(await read(id, () => get(id)), id);
      for (const id of TENANTS) assert.equal(await read(id, () => get('newer')), id);
      assert.equal(await app.tenancy.runInControlDatabase(() => get('control')), 'control');
    });

    it('also is for a service that something holds on to from the start', () => {
      for (const id of TENANTS) {
        assert.equal(
          read(id, () => held.counter.add(id)),
          1
        );
        assert.equal(
          read(id, () => held.add(id)),
          2
        );
        assert.equal(
          read(id, () => serviceOf(app, 'report').add(`${id} report`)),
          3
        );
        assert.deepEqual(
          read(id, () => [held.next(), held.next()]),
          [1, 2]
        );
      }
      // Also what is not a method
      for (const id of TENANTS) {
        assert.equal(
          read(id, () => held.counter.last),
          `${id} report`
        );
      }
      assert.equal(
        app.tenancy.runInControlDatabase(() => held.counter.last),
        null
      );
    });

    it('covers controllers', () => {
      const find = () => app.strapi.get('controllers').get(`${MEMO}.visits`).find();
      assert.deepEqual(
        TENANTS.map((id) => read(id, find)),
        [1, 1]
      );
    });

    it('has settings of the tenant, also after they change', async () => {
      const other = await createMemoApp({ separateMemory: [MEMO] });
      setColor(other, 'acme', 'red');
      assert.deepEqual(readColors(other), ['red', 'blue']);
      await other.stop();
      globalThis.strapi = app.strapi;

      const add = () => serviceOf(app, 'counter').add('again');
      assert.ok(read('acme', add) > 1);
      setColor(app, 'acme', 'green');
      assert.deepEqual(readColors(app), ['green', 'blue']);
      assert.equal(read('acme', add), 1);
      assert.ok(read('globex', add) > 1);
    });

    it('leaves marks alone that can not change, but never a method', () => {
      const mark = Symbol('mark');
      app.strapi.get('services').add(MEMO, {
        marked: () => {
          let total = 0;
          return Object.defineProperty({ add: () => (total += 1) }, mark, { value: true });
        },
        frozen: () => Object.freeze({ add() {} }),
      });

      for (const id of TENANTS) {
        assert.equal(
          read(id, () => serviceOf(app, 'marked').add()),
          1
        );
      }
      assert.equal(serviceOf(app, 'marked')[mark], true);
      assert.throws(
        () => serviceOf(app, 'frozen'),
        /can't give each tenant their own "plugin::memo\.frozen"/
      );
    });

    it('leaves services alone that are not made for it', () => {
      assert.equal(
        read('acme', () => serviceOf(app, 'plain').greet('Ann')),
        'Hello Ann'
      );
      assert.equal(serviceOf(app, 'missing'), undefined);
    });

    it('keeps what the app changed in a service', () => {
      const services = app.strapi.get('services');
      const counter = serviceOf(app, 'counter');
      const { add } = counter;
      counter.add = (name: string) => `added ${add(name)}`;
      services.extend(`${MEMO}.counter`, (current: any) => ({
        add: current.add,
        isExtended: true,
      }));

      for (const id of ['globex', 'acme', 'globex']) {
        const [text, isExtended] = read(id, () => [
          serviceOf(app, 'counter').add(id),
          serviceOf(app, 'counter').isExtended,
        ]);
        assert.match(text, /^added \d+$/);
        assert.equal(isExtended, true);
      }

      services.set(`${MEMO}.counter`, () => ({ add: () => 'replaced' }));
      assert.equal(
        read('acme', () => serviceOf(app, 'counter').add('acme')),
        'replaced'
      );
    });
  });

  it('is the normal one in a process for one tenant', async () => {
    const app = await createMemoApp({ pinned: 'acme', separateMemory: [MEMO] });
    try {
      const counter = serviceOf(app, 'counter');
      assert.equal(counter.add('acme'), 1);
      assert.equal(
        app.tenancy.run('acme', () => counter.add('acme')),
        2
      );
    } finally {
      await app.stop();
    }
  });

  it('is only separate for plugins that start later, and that exist', async () => {
    await assert.rejects(
      createMemoApp({ separateMemory: ['plugin::mmeo'] }),
      /can't find "plugin::mmeo" from "separateMemory"/
    );
    await assert.rejects(
      createMemoApp({ separateMemory: [MEMO], plugins: ['memo', 'strapi-tenanted'] }),
      /starts before strapi-tenanted.*Put strapi-tenanted first/
    );
  });
});
