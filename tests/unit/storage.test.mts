import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, describe, it } from 'node:test';

import { createApp, hostOf } from '../helpers/app.mts';
import type { App } from '../helpers/app.mts';
import type { ProviderOptions, StorageTenant } from '../../server/src/services/storage.ts';

describe('Files', () => {
  let app: App;

  afterEach(() => app?.stop());

  type File = { hash: string; ext: string; stream: Readable; url?: string };
  const newFile = (hash: string, text = hash): File => ({
    hash,
    ext: '.txt',
    stream: Readable.from([text]),
  });

  const waitUntilDone = async (id: string) => {
    for (;;) {
      const tenant = await app.provisioner.find(id);
      if (tenant.status !== 'provisioning') return tenant;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };
  const create = async (id: string, overrides?: object) => {
    await app.provisioner.create({
      id,
      hostname: hostOf(id),
      connection: app.connectionOf(id),
      ...overrides,
    });
    return waitUntilDone(id);
  };

  describe("with Strapi's local provider", () => {
    const folderOf = (id: string) => path.join(app.dir, 'tenants', id, 'public/uploads');

    it("puts each tenant's uploads in their own folder", async () => {
      app = await createApp({ tenants: [] });
      await create('acme');
      await create('globex');

      // The same name, to show that nothing depends on names being different
      await Promise.all(
        ['acme', 'globex'].map((id) =>
          app.tenancy.run(id, async () => {
            const file = newFile('logo', id);
            await app.getProvider().uploadStream(file);
            assert.equal(file.url, '/uploads/logo.txt');
          })
        )
      );
      for (const id of ['acme', 'globex']) {
        assert.equal(fs.readFileSync(path.join(folderOf(id), 'logo.txt'), 'utf8'), id);
      }
      assert.deepEqual(fs.readdirSync(path.join(app.dir, 'public/uploads')), []);

      await app.tenancy.run('acme', () => app.getProvider().delete(newFile('logo')));
      assert.deepEqual(fs.readdirSync(folderOf('acme')), []);
      assert.deepEqual(fs.readdirSync(folderOf('globex')), ['logo.txt']);
    });

    it("gives code that asks for the public folder the tenant's one", async () => {
      app = await createApp();
      const shared = path.join(app.dir, 'public');
      const read = () => [
        app.strapi.dirs.static.public,
        app.strapi.config.get('dirs.static.public', shared),
      ];
      const own = path.join(app.dir, 'tenants/acme/public');
      assert.deepEqual(app.tenancy.run('acme', read), [own, own]);
      assert.deepEqual(app.tenancy.runInControlDatabase(read), [shared, shared]);
      assert.equal(
        app.tenancy.run('acme', () => app.strapi.dirs.app.root),
        app.dir
      );
    });

    it('uses the shared provider on a control hostname', async () => {
      app = await createApp();
      const file = newFile('root');
      await app.tenancy.runInControlDatabase(() => app.getProvider().uploadStream(file));
      assert.deepEqual(app.sharedCalls, [file]);
    });

    it('does not give a new tenant files that were left behind', async () => {
      app = await createApp({ tenants: [] });
      fs.mkdirSync(folderOf('acme'), { recursive: true });
      const failed = await create('acme');
      assert.equal(failed.status, 'failed');
      assert.match(failed.error!, /Could not prepare the storage.*exists/);

      fs.rmSync(path.join(app.dir, 'tenants/acme'), { recursive: true });
      await app.provisioner.retry('acme');
      assert.equal((await waitUntilDone('acme')).status, 'ready');
    });

    it('keeps the folder when a later step fails and is tried again', async () => {
      app = await createApp({ tenants: [] });
      const { migrate } = app.provisioner;
      app.provisioner.migrate = async () => {
        // An app can add files while it is being set up
        fs.writeFileSync(path.join(folderOf('acme'), 'seed.txt'), '');
        throw new Error('Broken');
      };
      assert.equal((await create('acme')).status, 'failed');

      app.provisioner.migrate = migrate;
      await app.provisioner.retry('acme');
      assert.equal((await waitUntilDone('acme')).status, 'ready');
      assert.deepEqual(fs.readdirSync(folderOf('acme')), ['seed.txt']);
    });

    it('leaves nothing behind when "uploads.setUp" fails, so it can be tried again', async () => {
      const found: string[][] = [];
      app = await createApp({
        tenants: [],
        uploads: {
          async setUp({ id }) {
            found.push(fs.readdirSync(folderOf(id)));
            fs.writeFileSync(path.join(folderOf(id), 'welcome.txt'), '');
            if (found.length < 3) throw new Error('Not now');
          },
        },
      });
      assert.match((await create('acme')).error!, /Could not prepare the storage: Not now/);
      await app.provisioner.retry('acme');
      assert.match((await waitUntilDone('acme')).error!, /Could not prepare the storage: Not now/);

      // Someone else can have the id as well
      await app.lifecycle.delete('acme');
      while ((await app.rows('tenant')).length > 0) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      assert.equal((await create('acme')).status, 'ready');
      assert.deepEqual(found, [[], [], []]);
      assert.deepEqual(fs.readdirSync(folderOf('acme')), ['welcome.txt']);
    });

    it('refuses to keep tenants in the folder that every hostname serves', async () => {
      for (const directory of ['public', 'public/tenants', './public/../public/uploads']) {
        await assert.rejects(createApp({ uploads: { directory } }), /can't be in/, directory);
      }
      app = await createApp({ uploads: { directory: 'public-tenants' } });
    });

    it('refuses "storage", which would have no effect', async () => {
      app = await createApp({ tenants: [] });
      await assert.rejects(create('acme', { storage: { bucket: 'a' } }), { status: 400 });
    });
  });

  describe('with another provider', () => {
    const upload = {
      provider: 'Fake',
      providerOptions: { region: 'eu', bucket: 'shared' },
      actionOptions: { uploadStream: { acl: 'private' }, replaceStream: { acl: 'replaced' } },
    };
    const providerOptions = ({ id, storage }: StorageTenant, options: ProviderOptions) => ({
      ...options,
      bucket: storage?.bucket ?? `files-${id}`,
    });

    it('creates one for each tenant, with the options for that tenant', async () => {
      app = await createApp({ upload, uploads: { providerOptions } });
      const instances: Record<string, unknown> = {};
      for (const id of ['acme', 'globex', 'acme']) {
        await app.tenancy.run(id, async () => {
          const instance = await app.getProvider().delete('file');
          assert.deepEqual(instance.options, { region: 'eu', bucket: `files-${id}` });
          instances[id] ??= instance;
          assert.equal(instance, instances[id]);
        });
      }
      assert.notEqual(instances.acme, instances.globex);
    });

    it('calls it the way that the upload plugin does', async () => {
      app = await createApp({ upload, uploads: { providerOptions } });
      await app.tenancy.run('acme', async () => {
        const provider = app.getProvider();
        await provider.uploadStream('a');
        await provider.uploadStream('b', { acl: 'own' });
        await provider.replaceStream('new', 'old');
        const { calls } = await provider.delete('c');
        assert.deepEqual(calls, [
          ['uploadStream', 'a', { acl: 'private' }],
          ['uploadStream', 'b', { acl: 'own' }],
          ['replaceStream', 'new', 'old', { acl: 'replaced' }],
          ['delete', 'c', undefined],
        ]);
        // The upload plugin has defaults for what a provider leaves out, and checks for the rest
        assert.equal(provider.isPrivate(), false);
        assert.equal(typeof provider.upload, 'undefined');
      });
    });

    it('refuses to start or to run without a separate place for each tenant', async () => {
      await assert.rejects(createApp({ upload }), /needs "uploads.providerOptions"/);

      app = await createApp({
        upload,
        uploads: { providerOptions: (_tenant, options) => options },
      });
      assert.throws(
        () => app.tenancy.run('acme', () => app.getProvider().uploadStream),
        /files would not be separate/
      );
    });

    it('sets up the storage of a new tenant, with what was sent for it', async () => {
      const calls: unknown[] = [];
      app = await createApp({
        tenants: [],
        upload,
        uploads: { providerOptions, setUp: async (...args) => calls.push(args) },
      });
      assert.equal((await create('acme')).status, 'ready');
      assert.equal((await create('globex', { storage: { bucket: 'theirs' } })).status, 'ready');

      assert.deepEqual(calls, [
        [
          { id: 'acme', storage: undefined },
          { region: 'eu', bucket: 'files-acme' },
        ],
        [
          { id: 'globex', storage: { bucket: 'theirs' } },
          { region: 'eu', bucket: 'theirs' },
        ],
      ]);
      assert.ok(!JSON.stringify(await app.rows('tenant')).includes('theirs'));

      for (const bucket of ['theirs', 'files-acme']) {
        await assert.rejects(create('initech', { storage: { bucket } }), { status: 409 }, bucket);
      }
      await assert.rejects(create('initech', { storage: 'theirs' }), { status: 400 });
    });
  });
});
