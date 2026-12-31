import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { playground } from '../../scripts/lib/playground.mts';
import { createBucket, createS3Client, listBuckets, listFiles } from '../../scripts/lib/s3.mts';
import { hostOf, startPlayground } from '../helpers/playground.mts';
import type { Playground } from '../helpers/playground.mts';

// Runs the playground with Strapi's own S3 provider, which knows nothing about tenants
describe('Tenants with files in S3', () => {
  let app: Playground;
  let client: ReturnType<typeof createS3Client>;

  const bucketOf = (id: string) => `${app.env.S3_BUCKET_PREFIX}${id}`;
  const filesOf = (id: string) => listFiles(client, bucketOf(id));

  before(async () => {
    app = await startPlayground({ s3: true });
    client = createS3Client(app.env);
    await app.createTenants('acme', 'globex');
  });

  after(() => app?.stop());

  it("keeps each tenant's files in a bucket of its own", async () => {
    const sharp = createRequire(
      createRequire(path.join(playground, 'package.json')).resolve('@strapi/strapi/package.json')
    )('sharp');
    const image = await sharp({
      create: { width: 600, height: 600, channels: 3, background: 'red' },
    })
      .png()
      .toBuffer();

    const { token } = await app.loginAsNewAdmin('acme');
    const file = await app.upload('acme', token, 'photo.png', 'image/png', image);

    // Strapi also makes smaller versions, which have to end up in the same place
    const names = [file, ...Object.values(file.formats)].map(({ hash, ext }) => `${hash}${ext}`);
    assert.ok(names.length > 1);
    assert.deepEqual(await filesOf('acme'), names.sort());
    assert.deepEqual(await filesOf('globex'), []);
    assert.deepEqual(await filesOf('control'), []);

    // The files are private. Strapi signs the URLs it gives to someone who may see them.
    const { json } = await app.request('acme', `/upload/files/${file.id}`, { token });
    const signed = new URL(json.url);
    assert.equal(signed.pathname, `/${bucketOf('acme')}/${file.hash}.png`);
    assert.equal((await fetch(signed)).status, 200);
    signed.search = '';
    assert.equal((await fetch(signed)).status, 403);

    const remove = { method: 'DELETE', token };
    assert.equal((await app.request('acme', `/upload/files/${file.id}`, remove)).status, 200);
    assert.deepEqual(await filesOf('acme'), []);
  });

  it('uses the bucket that a customer already has', async () => {
    await createBucket(client, bucketOf('theirs'));
    const body = {
      id: 'moved',
      hostname: hostOf('moved'),
      storage: { bucket: bucketOf('theirs') },
    };
    assert.equal((await app.postTenant(body)).status, 202);
    const other = { ...body, id: 'other', hostname: hostOf('other') };
    assert.equal((await app.postTenant(other)).status, 409);
    assert.equal((await app.waitForTenant('moved')).status, 'ready');

    const { token } = await app.loginAsNewAdmin('moved');
    const { hash } = await app.upload('moved', token, 'a.txt', 'text/plain', 'A');
    assert.deepEqual(await filesOf('theirs'), [`${hash}.txt`]);
  });

  it('does not give a new tenant a bucket that was left behind', async () => {
    await createBucket(client, bucketOf('taken'));
    await app.postTenant({ id: 'taken', hostname: hostOf('taken') });
    const tenant = await app.waitForTenant('taken');
    assert.equal(tenant.status, 'failed');
    assert.match(tenant.error!, /Could not prepare the storage.*already exists/);
    assert.equal((await app.request('taken', '/admin/init')).status, 503);
  });

  it("removes a deleted tenant's bucket with its files, but not one that the customer brought", async () => {
    for (const id of ['globex', 'moved']) {
      const { token } = await app.loginAsNewAdmin(id);
      await app.upload(id, token, 'a.txt', 'text/plain', 'A');
      assert.equal((await app.change(id, 'delete')).status, 200);
      await app.strapi.service('plugin::strapi-tenanted.lifecycle').purgeDue();
    }
    // Nothing happens to them for now
    assert.equal((await filesOf('globex')).length, 1);
    const theirs = await filesOf('theirs');

    await app.removeForGood('globex');
    await app.removeForGood('moved');
    const buckets = await listBuckets(client);
    assert.ok(!buckets.includes(bucketOf('globex')));
    assert.ok(buckets.includes(bucketOf('acme')));
    assert.deepEqual(await filesOf('theirs'), theirs);
  });
});
