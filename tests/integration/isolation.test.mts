import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { after, before, beforeEach, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import mysql from 'mysql2/promise';

import { withRoot } from '../../scripts/lib/mysql.mts';
import { playground } from '../../scripts/lib/playground.mts';
import {
  CONTROL_HOST,
  hostOf,
  INTERNAL_KEY,
  PASSWORD,
  startPlayground,
} from '../helpers/playground.mts';
import type { Playground } from '../helpers/playground.mts';
import type { AddressInfo } from 'node:net';
import type { RowDataPacket } from 'mysql2/promise';
import type { Context } from 'koa';

const COURSE = 'api::course.course';
const TOPIC = 'api::topic.topic';
const COURSES_URL = `/content-manager/collection-types/${COURSE}`;

const titles = ({ json }: { json: any }) =>
  json.data.map(({ title }: { title: string }) => title).sort();

const waitFor = async (check: () => unknown) => {
  const deadline = Date.now() + 5000;
  while (!check()) {
    assert.ok(Date.now() < deadline, 'Timed out');
    await sleep(20);
  }
};

describe('Tenants in the playground', () => {
  let app: Playground;

  // Looks in MySQL directly, so a mistake in the plugin can't hide itself
  const count = (id: string) =>
    withRoot(async (connection) => {
      const tables = ['courses', 'topics', 'courses_topics_lnk'];
      const queries = tables.map((name) => `(SELECT COUNT(*) FROM ??.${name}) AS ${name}`);
      const [[row]] = await connection.query<RowDataPacket[]>(
        `SELECT ${queries.join(', ')}`,
        tables.map(() => app.databaseOf(id))
      );
      return { ...row };
    });

  const createCourse = (tenant: string, title: string, topicNames: string[] = []) =>
    app.tenancy.run(tenant, async () => {
      const topics = [];
      for (const name of topicNames) {
        const { documentId } = await app.strapi.documents(TOPIC).create({ data: { name } });
        topics.push(documentId);
      }
      return app.strapi.documents(COURSE).create({ data: { title, topics }, status: 'published' });
    });

  before(async () => {
    app = await startPlayground();
    await app.createTenants('acme', 'globex');
    for (const tenant of ['acme', 'globex']) {
      await app.allowPublic(tenant, `${COURSE}.find`, `${COURSE}.findOne`, `${TOPIC}.find`);
      // The same title in both, which also shows that "unique" is per tenant
      await createCourse(tenant, 'Induction', [`${tenant} topic`]);
      await createCourse(tenant, `${tenant} course`);
    }
  });

  after(() => app?.stop());

  it('starts without errors', () => {
    assert.deepEqual(app.startupErrors, []);
  });

  describe('content', () => {
    it('gives each hostname its own content while requests overlap', async () => {
      const responses = await Promise.all(
        Array.from({ length: 200 }, async (_, i) => {
          const tenant = i % 2 ? 'acme' : 'globex';
          const response = await app.request(tenant, '/api/courses?populate=topics');
          return { tenant, response };
        })
      );

      for (const { tenant, response } of responses) {
        assert.equal(response.status, 200);
        assert.deepEqual(titles(response), ['Induction', `${tenant} course`]);
        const { topics } = response.json.data.find(
          ({ title }: { title: string }) => title === 'Induction'
        );
        assert.deepEqual(
          topics.map(({ name }: { name: string }) => name),
          [`${tenant} topic`]
        );
      }
    });

    it("does not find another tenant's entry by its id", async () => {
      const { json } = await app.request('acme', '/api/courses?filters[title]=acme%20course');
      const { documentId } = json.data[0];

      assert.equal((await app.request('acme', `/api/courses/${documentId}`)).status, 200);
      assert.equal((await app.request('globex', `/api/courses/${documentId}`)).status, 404);
    });

    it('only writes to its own database when an admin creates, publishes and deletes', async () => {
      // The control database's name ends in "root"
      const others = ['globex', 'root'];
      const before = await Promise.all(others.map(count));
      const ownBefore = await count('acme');

      const { token } = await app.loginAsNewAdmin('acme');
      const { json: topics } = await app.request('acme', '/api/topics');
      const created = await app.request('acme', COURSES_URL, {
        method: 'POST',
        token,
        body: { title: 'Made by an admin', topics: { connect: [topics.data[0]] } },
      });
      assert.equal(created.status, 201);
      const { documentId } = created.json.data;

      const published = await app.request('acme', `${COURSES_URL}/${documentId}/actions/publish`, {
        method: 'POST',
        token,
        body: { title: 'Made by an admin' },
      });
      assert.equal(published.status, 200);
      const { courses, courses_topics_lnk } = await count('acme');
      assert.equal(courses, ownBefore.courses + 2);
      assert.equal(courses_topics_lnk, ownBefore.courses_topics_lnk + 2);

      const deleted = await app.request('acme', `${COURSES_URL}/${documentId}`, {
        method: 'DELETE',
        token,
      });
      assert.equal(deleted.status, 200);

      assert.deepEqual(await count('acme'), ownBefore);
      assert.deepEqual(await Promise.all(others.map(count)), before);
    });
  });

  it("gives code that connects by itself the tenant's own database, such as to back it up", async () => {
    const connect = async () => {
      const { host, port, user, password } = app.strapi.db.config.connection.connection as any;
      const { database } = app.strapi.config.get<{ database: string }>(
        'database.connection.connection'
      );
      const connection = await mysql.createConnection({
        ...{ host, port, user, password, database },
        allowPublicKeyRetrieval: true,
      });
      const [rows] = await connection.query<RowDataPacket[]>('SELECT DATABASE() AS name');
      await connection.end();
      return rows[0].name;
    };

    for (const tenant of ['acme', 'globex']) {
      await app.handleRequest(tenant, async () => {
        assert.equal(await connect(), app.databaseOf(tenant));
        // So that it doesn't end up in a log
        const settings = app.strapi.db.config.connection.connection as any;
        assert.ok(!Object.keys(settings).includes('password'));
      });
    }
    assert.equal(await app.tenancy.runInControlDatabase(connect), app.env.DATABASE_NAME);
  });

  describe('signing in', () => {
    it("refuses another tenant's admin session", async () => {
      const { email, token, cookie } = await app.loginAsNewAdmin('acme');
      const refresh = { method: 'POST', cookie, body: {} };

      assert.equal((await app.request('acme', '/admin/users/me', { token })).status, 200);
      assert.equal((await app.request('globex', '/admin/users/me', { token })).status, 401);
      assert.equal((await app.request('globex', '/admin/access-token', refresh)).status, 401);
      assert.equal((await app.request('acme', '/admin/access-token', refresh)).status, 200);
      assert.equal((await app.login('globex', email)).status, 400);
    });

    it("refuses another tenant's website user, even when both have the same user id", async () => {
      const register = async (tenant: string) => {
        const username = `${tenant}-learner`;
        const { status, json } = await app.request(tenant, '/api/auth/local/register', {
          method: 'POST',
          body: { username, email: `${username}@example.com`, password: PASSWORD },
        });
        assert.equal(status, 200);
        return json;
      };
      const acme = await register('acme');
      const globex = await register('globex');
      assert.equal(acme.user.id, globex.user.id);

      const getMe = (tenant: string, token: string) =>
        app.request(tenant, '/api/users/me', { token });
      assert.equal((await getMe('acme', acme.jwt)).json.username, 'acme-learner');
      assert.equal((await getMe('globex', globex.jwt)).json.username, 'globex-learner');
      assert.equal((await getMe('globex', acme.jwt)).status, 401);
    });

    it("ignores another tenant's session, which plugins can use to remember who signed in", async () => {
      const { cookie } = await app.handleRequest('acme', (ctx) => {
        ctx.session.user = 'ann';
      });
      const readUser = async (tenant: string) => {
        let user;
        await app.handleRequest(tenant, (ctx) => (user = ctx.session.user), { cookie });
        return user;
      };

      assert.equal(await readUser('acme'), 'ann');
      assert.equal(await readUser('globex'), undefined);
    });

    it("refuses another tenant's API token", async () => {
      const accessKey = await app.createApiToken('acme');
      const create = (tenant: string) =>
        app.request(tenant, '/api/topics', {
          method: 'POST',
          token: accessKey,
          body: { data: { name: 'From an API token' } },
        });

      assert.equal((await create('acme')).status, 201);
      assert.equal((await create('globex')).status, 401);
    });

    it("does not count failed attempts at another tenant's limit", async () => {
      const attempt = async (tenant: string, url: string, body: unknown) =>
        (await app.request(tenant, url, { method: 'POST', body })).status;
      const attemptUntilRefused = async (...args: Parameters<typeof attempt>) => {
        for (let tries = 0; tries < 20; tries += 1) {
          if ((await attempt(...args)) === 429) return;
        }
        assert.fail('Nothing limits this');
      };

      const email = 'someone@example.com';
      for (const [url, body, status] of [
        ['/admin/login', { email, password: 'wrong' }, 400],
        ['/admin/forgot-password', { email }, 204],
        // By address only, so this is about everyone behind the same one
        ['/api/auth/local', { identifier: email, password: 'wrong' }, 400],
      ] as const) {
        await attemptUntilRefused('acme', url, body);
        assert.equal(await attempt('globex', url, body), status, url);
        assert.equal(await attempt('acme', url, body), 429, url);
      }
    });
  });

  describe('files', () => {
    const sharedUploads = path.join(playground, 'public/uploads');

    it("keeps uploads in the tenant's own folder, and only serves them there", async () => {
      const before = fs.readdirSync(sharedUploads);
      const { token } = await app.loginAsNewAdmin('acme');
      const { id, url } = await app.upload('acme', token, 'contract.txt', 'text/plain', 'Secret');
      const name = url.replace('/uploads/', '');

      assert.match(url, /^\/uploads\/contract_\w+\.txt$/);
      assert.deepEqual(fs.readdirSync(path.join(app.folderOf('acme'), 'uploads')), [name]);
      assert.deepEqual(fs.readdirSync(path.join(app.folderOf('globex'), 'uploads')), []);
      assert.deepEqual(fs.readdirSync(sharedUploads), before);

      const own = await app.request('acme', url);
      assert.equal(own.status, 200);
      assert.equal(own.json, 'Secret');
      assert.equal(own.headers['x-content-type-options'], 'nosniff');
      const part = await app.request('acme', url, { range: 'bytes=0-2' });
      assert.equal(part.status, 206);
      assert.equal(part.json, 'Sec');

      const inOtherFolder = `../../../acme/public/uploads/${name}`;
      for (const spelling of [
        url,
        `/%75ploads/${name}`,
        `//uploads/${name}`,
        `/uploads/./${name}`,
        `/uploads/${inOtherFolder}`,
        `/uploads/${encodeURIComponent(inOtherFolder)}`,
        `/uploads/${inOtherFolder.replaceAll('/', '\\')}`,
        `/x.txt/../${inOtherFolder}`,
        `/uploads/%E0%A4%A`,
      ]) {
        const { status, json } = await app.request('globex', spelling);
        assert.ok([400, 403, 404].includes(status), `${spelling} returned ${status}`);
        assert.notEqual(json, 'Secret', spelling);
      }
      assert.equal((await app.requestControl(url)).status, 404);

      const { token: otherToken } = await app.loginAsNewAdmin('globex');
      const list = await app.request('globex', '/upload/files', { token: otherToken });
      assert.deepEqual(list.json.results, []);

      const remove = { method: 'DELETE', token };
      assert.equal((await app.request('acme', `/upload/files/${id}`, remove)).status, 200);
      assert.deepEqual(fs.readdirSync(path.join(app.folderOf('acme'), 'uploads')), []);
    });

    it('serves the same path from a different folder for each tenant', async () => {
      // Like the uploads folder of a customer who moves here, copied over as it is
      for (const tenant of ['acme', 'globex']) {
        fs.writeFileSync(
          path.join(app.folderOf(tenant), 'uploads/logo.svg'),
          `<svg id="${tenant}"/>`
        );
      }
      for (const tenant of ['acme', 'globex']) {
        const { status, json } = await app.request(tenant, '/uploads/logo.svg');
        assert.equal(status, 200);
        assert.equal(json, `<svg id="${tenant}"/>`);
      }
      assert.equal((await app.requestControl('/uploads/logo.svg')).status, 404);
    });

    it('lets a tenant replace the files that come with the app', async () => {
      const read = async (tenant: string) => (await app.request(tenant, '/robots.txt')).json;
      const shared = fs.readFileSync(path.join(playground, 'public/robots.txt'), 'utf8');
      fs.writeFileSync(path.join(app.folderOf('acme'), 'robots.txt'), 'Acme');

      assert.equal(await read('acme'), 'Acme');
      assert.equal(await read('globex'), shared);
    });

    it('lets a tenant have their own icon', async () => {
      const read = (host: string) => app.requestHost(host, '/favicon.ico');
      const shared = await read(CONTROL_HOST);
      assert.equal(shared.status, 200);
      fs.writeFileSync(path.join(app.folderOf('acme'), 'favicon.ico'), 'Acme');

      const own = await read(hostOf('acme'));
      assert.equal(own.json, 'Acme');
      assert.equal(own.headers['x-content-type-options'], 'nosniff');
      assert.equal((await read(hostOf('globex'))).json, shared.json);
      assert.equal((await read(CONTROL_HOST)).json, shared.json);
    });

    it("never serves the shared folder's uploads on a tenant's hostname", async () => {
      const { token } = await app.loginAsNewAdmin();
      const { id, url } = await app.upload(undefined, token, 'root.txt', 'text/plain', 'Root');
      try {
        assert.equal((await app.requestControl(url)).json, 'Root');
        for (const path of [url, url.replace('/uploads', '/%75ploads'), `/${url}`]) {
          const { status, json } = await app.request('acme', path);
          assert.ok([400, 404].includes(status), `${path} returned ${status}`);
          assert.notEqual(json, 'Root', path);
        }
      } finally {
        await app.requestControl(`/upload/files/${id}`, { method: 'DELETE', token });
      }
    });
  });

  describe('webhooks', () => {
    const received: { path: string; title: string }[] = [];
    let receiver: http.Server;

    const urlOf = (name: string) =>
      `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/${name}`;
    const waitForWebhooks = async (count: number) => {
      await waitFor(() => received.length >= count);
      // Long enough for one that should not have been sent to arrive
      await sleep(300);
      return received.sort((a, b) => a.path.localeCompare(b.path));
    };

    before(async () => {
      receiver = http.createServer(async (req, res) => {
        const body = JSON.parse((await req.toArray()).join(''));
        received.push({ path: req.url!, title: body.entry.title });
        res.end();
      });
      await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve));

      for (const tenant of ['acme', 'globex', undefined]) {
        const { token } = await app.loginAsNewAdmin(tenant);
        const { status } = await app.requestHost(
          tenant ? hostOf(tenant) : CONTROL_HOST,
          '/admin/webhooks',
          {
            method: 'POST',
            token,
            body: {
              name: 'Test',
              url: urlOf(tenant ?? 'control'),
              headers: {},
              events: ['entry.publish'],
            },
          }
        );
        assert.equal(status, 201);
      }
    });

    beforeEach(() => {
      received.length = 0;
    });

    after(async () => {
      await new Promise((resolve) => receiver.close(resolve));
      for (const tenant of ['acme', 'globex', undefined]) {
        const removeAll = () => app.strapi.db.query('strapi::webhook').deleteMany();
        await (tenant
          ? app.tenancy.run(tenant, removeAll)
          : app.tenancy.runInControlDatabase(removeAll));
      }
    });

    it('are only sent for events at their own tenant, or on the control hostname', async () => {
      await createCourse('acme', 'Acme webhook');
      await createCourse('globex', 'Globex webhook');
      const { documentId } = await app.tenancy.runInControlDatabase(() =>
        app.strapi.documents(COURSE).create({
          data: { title: 'Control webhook' },
          status: 'published',
        })
      );

      try {
        assert.deepEqual(await waitForWebhooks(3), [
          { path: '/acme', title: 'Acme webhook' },
          { path: '/control', title: 'Control webhook' },
          { path: '/globex', title: 'Globex webhook' },
        ]);
      } finally {
        await app.tenancy.runInControlDatabase(() =>
          app.strapi.documents(COURSE).delete({ documentId })
        );
      }
    });

    it('leave out an entry in a release for a URL that hears about the release', async () => {
      const store = app.strapi.get('webhookStore');
      // Strapi only adds this event with a license
      store.addAllowedEvent('RELEASES_PUBLISH', 'releases.publish');
      const release = async (title: string) => {
        const documents = app.strapi.documents(COURSE);
        const { documentId } = await documents.create({ data: { title } });
        // What Strapi does around each entry of a release
        const releaseAction = { uid: COURSE, documentId, event: 'entry.publish' };
        await app.strapi.requestContext.run(
          { request: { url: '' }, state: { releaseId: 1, releaseAction } } as unknown as Context,
          (): any => documents.publish({ documentId })
        );
      };

      await app.tenancy.run('acme', async () => {
        await store.createWebhook({
          name: 'Releases',
          url: urlOf('releases'),
          headers: {},
          events: ['entry.publish', 'releases.publish'],
          isEnabled: true,
        });
        await release('In a release');
      });
      await createCourse('acme', 'On its own');

      assert.deepEqual(
        (await waitForWebhooks(3)).map(({ path, title }) => `${path} ${title}`).sort(),
        ['/acme In a release', '/acme On its own', '/releases On its own']
      );
    });
  });

  describe('from inside the network', () => {
    // Like a container that calls http://strapi:1337. Strapi sees a host that belongs to no tenant.
    const call = (path: string, headers?: Record<string, string>, options?: RequestInit) =>
      fetch(`http://127.0.0.1:${app.getPort()}${path}`, {
        ...options,
        headers: { 'X-Strapi-Tenant-Key': INTERNAL_KEY, ...headers },
      });

    it('serves the content and files of the tenant that is named', async () => {
      for (const tenant of ['acme', 'globex']) {
        fs.writeFileSync(path.join(app.folderOf(tenant), 'uploads/internal.txt'), tenant);
      }
      const results = await Promise.all(
        Array.from({ length: 60 }, async (_, i) => {
          const tenant = i % 2 ? 'acme' : 'globex';
          const headers: Record<string, string> =
            i % 3 ? { 'X-Strapi-Tenant': tenant } : { 'X-Strapi-Tenant-Host': hostOf(tenant) };
          const courses = await call('/api/courses?filters[title][$endsWith]=course', headers);
          const file = await call('/uploads/internal.txt', headers);
          return { tenant, courses, json: await courses.json(), text: await file.text() };
        })
      );
      for (const { tenant, courses, json, text } of results) {
        assert.deepEqual(titles({ json }), [`${tenant} course`]);
        assert.equal(text, tenant);
        const vary = courses.headers.get('vary')!.toLowerCase();
        assert.ok(vary.includes('x-strapi-tenant') && vary.includes('x-strapi-tenant-host'), vary);
      }
    });

    it('signs website users in to the tenant that is named, and no other', async () => {
      const send = (tenant: string, path: string, body: unknown) =>
        call(
          path,
          { 'X-Strapi-Tenant': tenant, 'Content-Type': 'application/json' },
          { method: 'POST', body: JSON.stringify(body) }
        );
      const user = { username: 'internal', email: 'internal@example.com', password: PASSWORD };
      const { jwt } = await (await send('acme', '/api/auth/local/register', user)).json();
      const getMe = (tenant: string) =>
        call('/api/users/me', { 'X-Strapi-Tenant': tenant, Authorization: `Bearer ${jwt}` });

      assert.equal((await getMe('acme')).status, 200);
      assert.equal((await getMe('globex')).status, 401);
    });

    it('does not help anyone who does not have the key', async () => {
      const guess = { 'X-Strapi-Tenant-Key': 'guess' };
      assert.equal((await call('/api/courses')).status, 404);
      for (const headers of [
        { ...guess, 'X-Strapi-Tenant': 'acme' },
        { ...guess, 'X-Strapi-Tenant': 'control' },
      ]) {
        assert.equal((await call('/admin/init', headers)).status, 403);
      }
      // A cache in front of a website must not store another tenant's answer under its address
      const response = await app.request('globex', '/api/courses', { internal: { '': 'acme' } });
      assert.equal(response.status, 403);
      assert.equal(response.headers['cache-control'], 'no-store');
    });

    it('never lets the hostname of a visitor lead to the control database', async () => {
      for (const host of [CONTROL_HOST, 'control']) {
        const { status } = await call('/admin/init', { 'X-Strapi-Tenant-Host': host });
        assert.equal(status, 404, host);
      }
    });
  });

  describe('from Strapi itself', () => {
    // Like a plugin that downloads an image from Strapi to look at it
    const COURSES = '/api/courses?filters[title][$endsWith]=course';
    const getUrl = (path: string) => `http://127.0.0.1:${app.getPort()}${path}`;
    const agent = new http.Agent({ keepAlive: true, maxSockets: 2 });
    const getWithHttp = (path: string, options?: { headers: Record<string, string> }) =>
      new Promise<{ status?: number; json: any }>((resolve, reject) => {
        const request = http.get(getUrl(path), { agent, ...options }, async (response) => {
          const text = (await response.toArray()).join('');
          resolve({ status: response.statusCode, json: text.startsWith('{') && JSON.parse(text) });
        });
        request.on('error', reject);
      });
    const getWithFetch = async (path: string, options?: { headers: Record<string, string> }) => {
      const response = await fetch(getUrl(path), options);
      return { status: response.status, json: await response.json() };
    };

    after(() => agent.destroy());

    it('keeps the tenant, also when requests share a connection', async () => {
      await Promise.all(
        Array.from({ length: 120 }, async (_, i) => {
          const tenant = i % 2 ? 'acme' : 'globex';
          const get = i % 3 ? getWithHttp : getWithFetch;
          const response = await app.tenancy.run(tenant, () => get(COURSES));
          assert.equal(response.status, 200);
          assert.deepEqual(titles(response), [`${tenant} course`]);
        })
      );
    });

    it('stays in the control database', async () => {
      for (const get of [getWithHttp, getWithFetch]) {
        const { status } = await app.tenancy.runInControlDatabase(() => get('/admin/init'));
        assert.equal(status, 200);
      }
    });

    it('can still ask for another hostname or tenant', async () => {
      await app.tenancy.run('acme', async () => {
        const byHost = await getWithHttp(COURSES, { headers: { host: hostOf('globex') } });
        assert.deepEqual(titles(byHost), ['globex course']);
        const headers = { 'X-Strapi-Tenant': 'globex', 'X-Strapi-Tenant-Key': INTERNAL_KEY };
        for (const get of [getWithHttp, getWithFetch]) {
          assert.deepEqual(titles(await get(COURSES, { headers })), ['globex course']);
        }
      });
    });

    it('has no tenant outside of one, or when its request is over', async () => {
      for (const get of [getWithHttp, getWithFetch]) {
        assert.equal((await get(COURSES)).status, 404);
        let getLater: () => ReturnType<typeof get>;
        await app.tenancy.run('acme', async () => {
          getLater = AsyncLocalStorage.bind(() => get(COURSES));
        });
        assert.equal((await getLater!()).status, 404);
      }
    });

    it('tells nobody else about it', async () => {
      const seen: string[][] = [];
      const other = http.createServer((req, res) => {
        seen.push(Object.keys(req.headers).filter((name) => name.startsWith('x-strapi')));
        res.end('{}');
      });
      await new Promise<void>((resolve) => other.listen(0, '127.0.0.1', resolve));
      const url = `http://127.0.0.1:${(other.address() as AddressInfo).port}`;
      try {
        await app.tenancy.run('acme', async () => {
          await fetch(url);
          await new Promise((resolve) => http.get(url, (res) => res.resume().on('end', resolve)));
        });
      } finally {
        other.closeAllConnections();
        other.close();
      }
      assert.deepEqual(seen, [[], []]);
    });
  });

  describe('scheduled jobs', () => {
    const invoke = (name: string) =>
      app.strapi.cron.jobs.find((job) => job.name === name)!.job.invoke();

    it('runs a job from startup for every tenant, even if it fails for one', async () => {
      const seen: Record<string, number> = {};
      app.strapi.cron.add({
        countCourses: {
          options: '0 0 1 1 *',
          async task({ strapi }) {
            const { id } = app.tenancy.current()!;
            seen[id] = await strapi.documents(COURSE).count({ filters: { title: `${id} course` } });
            if (id === 'acme') throw new Error('Broken');
          },
        },
      });

      app.logged.length = 0;
      await invoke('countCourses');
      assert.deepEqual(seen, { acme: 1, globex: 1 });
      assert.ok(
        app.logged.some(
          ({ message, tenant }) =>
            tenant === 'acme' && message.startsWith('[acme] Cron job "countCourses" failed')
        )
      );
    });

    it('runs a job that a tenant added for that tenant only', async () => {
      const seen: string[] = [];
      const task = (): any => seen.push(app.tenancy.current()!.id);
      const job = { publishLater: { options: '0 0 1 1 *', task } };
      app.tenancy.run('acme', () => app.strapi.cron.add(job));
      app.tenancy.run('globex', () => app.strapi.cron.add(job));
      app.tenancy.run('globex', () => app.strapi.cron.remove('publishLater'));

      await invoke('acme:publishLater');
      assert.deepEqual(seen, ['acme']);
      assert.ok(!app.strapi.cron.jobs.some(({ name }) => name === 'globex:publishLater'));
    });
  });

  describe('failing safely', () => {
    it('answers an unknown hostname with a 404', async () => {
      for (const host of ['unknown.example.test', '127.0.0.1', 'acme.example.test.evil.test']) {
        for (const path of ['/api/courses', '/admin/init', '/uploads/acme--file.txt', '/']) {
          assert.equal((await app.requestHost(host, path)).status, 404, `${host}${path}`);
        }
      }
    });

    it('answers health checks on any hostname', async () => {
      assert.equal((await app.requestHost('10.0.0.1', '/_health')).status, 204);
    });

    it('ignores X-Forwarded-Host, because this app is not set up to trust a proxy', async () => {
      const forwardedHost = hostOf('acme');
      const direct = await app.requestHost('unknown.test', '/api/courses', { forwardedHost });
      assert.equal(direct.status, 404);

      const response = await app.request('globex', '/api/courses', { forwardedHost });
      assert.ok(titles(response).includes('globex course'));
    });

    it('refuses to use the database for a request that has no tenant', async () => {
      const { json } = await app.requestHost('unknown.test', '/test-without-tenant');
      assert.equal(json, 'TenantRequiredError');
    });

    it('refuses to use the database outside a tenant', async () => {
      await assert.rejects(async () => app.strapi.documents(COURSE).findMany(), {
        name: 'TenantRequiredError',
      });
      assert.throws(() => app.strapi.db.connection.raw('SELECT 1'), {
        name: 'TenantRequiredError',
      });
    });

    it('refuses to change tenant during a transaction', async () => {
      await app.tenancy.run('acme', () =>
        app.strapi.db.transaction(async () => {
          assert.throws(() => app.tenancy.run('globex', () => {}), /inside a database transaction/);
        })
      );
    });
  });
});
