import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, it } from 'node:test';

import { playground } from '../../scripts/lib/playground.mts';
import { plugin } from '../helpers/plugin.mts';
import type { PluginConfig } from '../../server/src/config/index.ts';

// Strapi's own way to read settings from the environment
const { env } = createRequire(path.join(playground, 'package.json'))('@strapi/utils');
const readDefaults = () =>
  (plugin.config.default as (context: { env: unknown }) => PluginConfig)({ env });

const validate = (overrides?: object) =>
  plugin.config.validator({
    ...readDefaults(),
    controlHostnames: ['root.example.test'],
    ...overrides,
  });

describe('Config', () => {
  it('needs a hostname for the root user', () => {
    validate();
    assert.throws(() => validate({ controlHostnames: [] }), /at least one hostname/);
    assert.throws(() => validate({ controlHostnames: undefined }), /a list of hostnames/);
    assert.throws(() => validate({ controlHostnames: ['https://root.test'] }), /not a hostname/);
  });

  it('refuses a setting that it does not have, such as a misspelled one', () => {
    assert.throws(
      () => validate({ seperateMemory: ['plugin::memo'] }),
      /no setting "seperateMemory"\. It has .*"separateMemory"/
    );
    const { provisioning, uploads } = readDefaults();
    assert.throws(
      () => validate({ provisioning: { ...provisioning, prefix: 'shop-' } }),
      /no setting "provisioning\.prefix"\. It has .*"provisioning\.databasePrefix"/
    );
    assert.throws(
      () => validate({ uploads: { ...uploads, teardown: () => {} } }),
      /no setting "uploads\.teardown"\. It has .*"uploads\.tearDown"/
    );
    // These belong to the database driver and its pool, which have many more
    validate({ provisioning: { ...provisioning, connection: { socketPath: '/tmp/mysql.sock' } } });
    validate({ pool: { min: 0, max: 5, idleTimeoutMillis: 1000 } });
  });

  it('takes what "strapi-tenanted init" saved from the environment', () => {
    assert.deepEqual(readDefaults().controlHostnames, []);
    assert.deepEqual(readDefaults().provisioning, { databasePrefix: 'tenant-', maxMinutes: 10 });

    const values = {
      TENANTED_CONTROL_HOSTNAMES: 'root.test,admin.test',
      TENANTED_DATABASE_PREFIX: 'shop-',
      TENANTED_PROVISIONER_USERNAME: 'creator',
      TENANTED_PROVISIONER_PASSWORD: 'secret',
    };
    Object.assign(process.env, values);
    try {
      assert.deepEqual(readDefaults().controlHostnames, ['root.test', 'admin.test']);
      assert.deepEqual(readDefaults().provisioning, {
        databasePrefix: 'shop-',
        maxMinutes: 10,
        connection: { user: 'creator', password: 'secret' },
      });
    } finally {
      for (const name of Object.keys(values)) delete process.env[name];
    }
  });

  it('refuses database prefixes that are too long or that MySQL reads as a pattern', () => {
    for (const databasePrefix of ['', 'a_', 'a%', 'tenants-x-', 'A-', '1-', '`', undefined]) {
      assert.throws(
        () => validate({ provisioning: { databasePrefix } }),
        /databasePrefix/,
        String(databasePrefix)
      );
    }
  });

  it('checks the settings for uploads', () => {
    const directory = 'tenants';
    validate({ uploads: { directory, providerOptions: () => ({}), setUp: async () => {} } });
    assert.throws(() => validate({ uploads: { directory: '' } }), /"uploads.directory"/);
    assert.throws(() => validate({ uploads: { directory, setUp: true } }), /"uploads.setUp"/);
    assert.throws(
      () => validate({ uploads: { directory, providerOptions: {} } }),
      /"uploads.providerOptions" must be a function/
    );
  });

  it('always stops setting a tenant up at some point', () => {
    for (const maxMinutes of [0, -1, '10', Number.NaN]) {
      assert.throws(
        () => validate({ provisioning: { databasePrefix: 'tenant-', maxMinutes } }),
        /maxMinutes/
      );
    }
  });

  it('checks the hosts that tenants can use inside the network', () => {
    validate({ allowedPrivateHosts: ['website', '10.0.0.5', '[::1]', 'Web.internal'] });
    for (const host of ['http://website', 'website:3000', 'website/', '10.0.0.0/8', '', 1]) {
      assert.throws(() => validate({ allowedPrivateHosts: [host] }), /"allowedPrivateHosts" must/);
    }
    assert.throws(() => validate({ allowedPrivateHosts: 'website' }), /"allowedPrivateHosts" must/);
  });

  it('checks the names of plugins that need separate memory', () => {
    validate({ separateMemory: ['plugin::memo', 'api::course'] });
    for (const separateMemory of ['plugin::memo', ['memo'], ['plugin::memo.settings'], [1], null]) {
      assert.throws(() => validate({ separateMemory }), /"separateMemory" must be a list of names/);
    }
    assert.throws(
      () => validate({ separateMemory: ['plugin::strapi-tenanted'] }),
      /can't have "plugin::strapi-tenanted"/
    );
  });

  it('checks what background work can go on after a request', () => {
    validate({ backgroundWork: { 'plugin::log.log': ['create'], 'api::shop.shop': ['sync'] } });
    validate({ backgroundWork: { 'plugin::log': true } });
    for (const backgroundWork of [
      ['plugin::log.log'],
      { 'plugin::log': ['create'] },
      { 'plugin::log.log': 'create' },
      { 'plugin::log.log': [] },
      { 'plugin::log.log': [1] },
      null,
    ]) {
      assert.throws(() => validate({ backgroundWork }), /"backgroundWork" must/);
    }
  });

  it('checks the paths that are answered without a tenant', () => {
    validate({ pathsWithoutTenant: ['/health', '/api/metrics'] });
    for (const pathsWithoutTenant of ['/health', ['health'], ['/health?full'], ['/a b'], [1]]) {
      assert.throws(() => validate({ pathsWithoutTenant }), /"pathsWithoutTenant" must/);
    }
  });

  it('always ends the sessions of the root user at tenants', () => {
    for (const rootSessionHours of [0, '4', Number.NaN]) {
      assert.throws(() => validate({ rootSessionHours }), /rootSessionHours/);
    }
  });

  it('always keeps deleted tenants for a while', () => {
    assert.equal(readDefaults().keepDeletedForDays, 30);
    validate({ keepDeletedForDays: 1 });
    for (const keepDeletedForDays of [0, -1, 1.5, '30', NaN, undefined]) {
      assert.throws(() => validate({ keepDeletedForDays }), /keepDeletedForDays/);
    }
  });

  it('refuses an internal key that is easy to guess', () => {
    validate({ internalKey: undefined });
    validate({ internalKey: 'x'.repeat(32) });
    for (const internalKey of ['', 'secret', 'x'.repeat(31), 12345, null]) {
      assert.throws(() => validate({ internalKey }), /"internalKey" must have at least 32/);
    }
  });
});
