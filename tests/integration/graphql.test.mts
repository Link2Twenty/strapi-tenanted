import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { hostOf, INTERNAL_KEY, PASSWORD, startPlayground } from '../helpers/playground.mts';
import type { Playground, RequestOptions } from '../helpers/playground.mts';

const COURSE = 'api::course.course';
const TOPIC = 'api::topic.topic';
const COURSES = '{ courses { title topics { name } } }';

describe('GraphQL in the playground', () => {
  let app: Playground;

  const send = (
    tenant: string,
    query: string,
    { variables, ...options }: RequestOptions & { variables?: object } = {}
  ) => app.request(tenant, '/graphql', { method: 'POST', body: { query, variables }, ...options });
  const errorOf = ({ json }: { json: any }) => json.errors?.[0].message;

  before(async () => {
    app = await startPlayground();
    await app.createTenants('acme', 'globex');
    for (const tenant of ['acme', 'globex']) {
      await app.allowPublic(tenant, `${COURSE}.find`, `${TOPIC}.find`);
      await app.tenancy.run(tenant, async () => {
        const topic = await app.strapi
          .documents(TOPIC)
          .create({ data: { name: `${tenant} topic` } });
        await app.strapi.documents(COURSE).create({
          data: { title: `${tenant} course`, topics: [topic.documentId] },
          status: 'published',
        });
      });
    }
  });

  after(() => app?.stop());

  const coursesOf = (tenant: string) => [
    { title: `${tenant} course`, topics: [{ name: `${tenant} topic` }] },
  ];

  it('gives each hostname its own content while queries overlap', async () => {
    await Promise.all(
      Array.from({ length: 200 }, async (_, i) => {
        const tenant = i % 2 ? 'acme' : 'globex';
        const { status, json } = await send(tenant, COURSES);
        assert.equal(status, 200);
        assert.deepEqual(json.data.courses, coursesOf(tenant));
      })
    );
  });

  it('finds the tenant from inside the network, and refuses an unknown hostname', async () => {
    const body = { query: COURSES };
    const { json } = await app.requestHost('strapi:1337', '/graphql', {
      method: 'POST',
      body,
      internal: { '': 'globex', key: INTERNAL_KEY },
    });
    assert.deepEqual(json.data.courses, coursesOf('globex'));
    const unknown = await app.requestHost(hostOf('nobody'), '/graphql', { method: 'POST', body });
    assert.equal(unknown.status, 404);
  });

  it("only changes content with the tenant's own API token", async () => {
    const token = await app.createApiToken('acme');
    const create = (tenant: string) =>
      send(tenant, 'mutation { createTopic(data: { name: "New" }) { documentId } }', { token });
    const count = (tenant: string) =>
      app.tenancy.run(tenant, () => app.strapi.db.query(TOPIC).count({ where: { name: 'New' } }));

    assert.equal((await create('globex')).status, 401);
    assert.deepEqual([await count('acme'), await count('globex')], [0, 0]);
    assert.equal(errorOf(await create('acme')), undefined);
    assert.deepEqual([await count('acme'), await count('globex')], [1, 0]);
  });

  it("refuses another tenant's website user, even when both have the same user id", async () => {
    const register = async (tenant: string) => {
      const { json } = await send(
        tenant,
        `mutation ($input: UsersPermissionsRegisterInput!) {
          register(input: $input) { jwt user { id } }
        }`,
        {
          variables: {
            input: { username: tenant, email: `${tenant}@example.com`, password: PASSWORD },
          },
        }
      );
      return json.data.register;
    };
    const acme = await register('acme');
    const globex = await register('globex');
    assert.equal(acme.user.id, globex.user.id);

    const getMe = (tenant: string, token: string) => send(tenant, '{ me { username } }', { token });
    assert.equal((await getMe('acme', acme.jwt)).json.data.me.username, 'acme');
    assert.equal((await getMe('globex', globex.jwt)).json.data.me.username, 'globex');
    assert.equal((await getMe('globex', acme.jwt)).status, 401);
  });

  it("does not count failed logins at another tenant's limit", async () => {
    const login = async (tenant: string) =>
      errorOf(
        await send(tenant, 'mutation { login(input: { identifier: "a", password: "b" }) { jwt } }')
      );
    const refused = await login('globex');
    let last;
    for (let tries = 0; tries < 20; tries += 1) last = await login('acme');
    assert.match(last, /too many requests/i);
    assert.equal(await login('globex'), refused);
    assert.doesNotMatch(refused, /too many requests/i);
  });
});
