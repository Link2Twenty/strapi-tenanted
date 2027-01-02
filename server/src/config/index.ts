import { isRecord, validateHostnames } from '../utils/validation';

import type { Plugin } from '@strapi/types';
import type { ProviderOptions, StorageTenant } from '../services/storage';

export type PluginConfig = {
  /** Where the root user signs in and manages tenants */
  controlHostnames: string[];
  /**
   * Lets other servers in the same network ask for a tenant with headers, instead of its hostname.
   * They have to send this key as well.
   */
  internalKey?: string;
  provisioning: {
    /**
     * Merged over `connection.connection` from config/database. The user in it creates each new
     * tenant's database. Without one, new tenants have to come with their own database.
     */
    connection?: Record<string, unknown>;
    /** Starts the name of every database and database user that the plugin creates */
    databasePrefix: string;
    /**
     * How long setting up one tenant can take, including changes to a database that they already had.
     * After that it is stopped, so that it doesn't keep others waiting, and it can be tried again.
     */
    maxMinutes: number;
  };
  uploads: {
    /**
     * Holds each tenant's public folder, at `<directory>/<tenant id>/public`. Strapi's local provider
     * keeps uploads there. Relative to the project.
     */
    directory: string;
    /**
     * Returns the upload provider's options for a tenant, such as another bucket. It gets the options
     * from the upload plugin's config. Needed for every provider except Strapi's local one.
     */
    providerOptions?: (tenant: StorageTenant, options: ProviderOptions) => ProviderOptions;
    /**
     * Prepares a new tenant's storage, such as by creating its bucket. If it fails, it runs again when
     * the tenant is retried.
     */
    setUp?: (tenant: StorageTenant, options: ProviderOptions) => unknown;
    /**
     * Removes the storage of a tenant whose time is up, such as its bucket with everything in it. If it
     * fails, it runs again an hour later.
     */
    tearDown?: (tenant: StorageTenant, options: ProviderOptions) => unknown;
  };
  /** How long a root user stays signed in to a tenant that they opened */
  rootSessionHours: number;
  /** How long a deleted tenant can be restored, before its database and files are removed */
  keepDeletedForDays: number;
  /**
   * For each tenant's connections. `max` also decides how much of the server a busy tenant can use,
   * because the rest of their requests wait for a connection.
   */
  pool: Record<string, unknown>;
  /**
   * How many connections all tenants can have open together, for each Strapi process. It has to be below
   * what the database server allows.
   */
  maxConnections: number;
  /**
   * Plugins that remember things about the tenant that used them last, such as "plugin::my-plugin". They
   * get services of their own for each tenant.
   */
  separateMemory: string[];
  /**
   * Plugins that don't wait for their own work, such as `{ 'plugin::my-plugin': true }`. What they start in
   * a request can go on for that tenant when it is over. To allow less, list the methods of a service
   * instead, such as `{ 'plugin::my-plugin.log': ['create'] }`. Only for work that is for the tenant of that
   * request, and not for a queue that everyone shares.
   */
  backgroundWork: Record<string, true | string[]>;
  /**
   * Answered on every hostname, and by IP address, such as "/health". They don't have a tenant, so they
   * can't use a database.
   */
  pathsWithoutTenant: string[];
  /**
   * Names or addresses inside the network that tenants' webhooks, sign-in providers and files from a URL
   * can use, such as "website". Without this, those only reach public addresses.
   */
  allowedPrivateHosts: string[];
};

// MySQL allows 32 characters in a user name, and a tenant's id can take up 24 of them. Hyphens are
// safe, but in GRANT an underscore would match any character.
const DATABASE_PREFIX_RE = /^[a-z][a-z0-9-]{0,7}$/;

const MIN_KEY_LENGTH = 32;

const NAMESPACE_RE = /^(plugin|api)::[^.\s]+$/;
const PLUGIN_RE = /^plugin::[^.\s]+$/;
const SERVICE_RE = /^(plugin|api)::[^.\s]+\.\S+$/;
const PATH_RE = /^\/[^?#\s]*$/;

// As objects, because TypeScript then notices when a setting from the type above is missing here
const SETTINGS: Record<keyof PluginConfig, true> = {
  controlHostnames: true,
  internalKey: true,
  provisioning: true,
  uploads: true,
  rootSessionHours: true,
  keepDeletedForDays: true,
  pool: true,
  maxConnections: true,
  separateMemory: true,
  backgroundWork: true,
  pathsWithoutTenant: true,
  allowedPrivateHosts: true,
};
const PROVISIONING_SETTINGS: Record<keyof PluginConfig['provisioning'], true> = {
  connection: true,
  databasePrefix: true,
  maxMinutes: true,
};
const UPLOADS_SETTINGS: Record<keyof PluginConfig['uploads'], true> = {
  directory: true,
  providerOptions: true,
  setUp: true,
  tearDown: true,
};

/** A misspelled setting would otherwise do nothing, also if it was meant to keep tenants apart */
const refuseUnknownSettings = (value: unknown, known: Record<string, true>, prefix = '') => {
  if (!isRecord(value)) return;
  const unknown = Object.keys(value).find((name) => !Object.hasOwn(known, name));
  if (unknown === undefined) return;
  const names = Object.keys(known).map((name) => `"${prefix}${name}"`);
  throw new Error(
    `strapi-tenanted has no setting "${prefix}${unknown}". It has ${names.slice(0, -1).join(', ')} and ${names.at(-1)}`
  );
};

/** Whether something is only a host, the way that it is in a URL */
const isHost = (value: unknown): boolean =>
  typeof value === 'string' &&
  URL.canParse(`http://${value}`) &&
  new URL(`http://${value}`).host === value.toLowerCase() &&
  new URL(`http://${value}`).port === '';

const config: Plugin.LoadedPlugin['config'] = {
  // The ones from the environment are what "strapi-tenanted init" saves. config/plugins wins from them
  default: ({ env }) => ({
    controlHostnames: env.array('TENANTED_CONTROL_HOSTNAMES', []),
    provisioning: {
      databasePrefix: env('TENANTED_DATABASE_PREFIX', 'tenant-'),
      maxMinutes: 10,
      ...(env('TENANTED_PROVISIONER_USERNAME') && {
        connection: {
          user: env('TENANTED_PROVISIONER_USERNAME'),
          password: env('TENANTED_PROVISIONER_PASSWORD'),
        },
      }),
    },
    uploads: { directory: 'tenants' },
    rootSessionHours: 4,
    keepDeletedForDays: 30,
    // Every tenant has its own pool, so an idle one should not hold any connections
    pool: { min: 0, max: 5 },
    // MySQL allows 151 by default, and the control database and new tenants need some too. Postgres only
    // allows 100, so there one of the two has to change
    maxConnections: 100,
    separateMemory: [],
    backgroundWork: {},
    pathsWithoutTenant: [],
    allowedPrivateHosts: [],
  }),
  validator(config) {
    refuseUnknownSettings(config, SETTINGS);
    refuseUnknownSettings(config.provisioning, PROVISIONING_SETTINGS, 'provisioning.');
    refuseUnknownSettings(config.uploads, UPLOADS_SETTINGS, 'uploads.');

    if (validateHostnames(config.controlHostnames, '"controlHostnames"').length === 0) {
      throw new Error(
        '"controlHostnames" needs at least one hostname. Run "npx strapi-tenanted init" to set everything up'
      );
    }

    const { internalKey } = config;
    if (
      internalKey !== undefined &&
      (typeof internalKey !== 'string' || internalKey.length < MIN_KEY_LENGTH)
    ) {
      throw new Error(`"internalKey" must have at least ${MIN_KEY_LENGTH} characters`);
    }

    const { connection, databasePrefix, maxMinutes } =
      config.provisioning as PluginConfig['provisioning'];
    if (connection !== undefined && !isRecord(connection)) {
      throw new Error('"provisioning.connection" must be an object');
    }
    if (!DATABASE_PREFIX_RE.test(databasePrefix)) {
      throw new Error(
        '"provisioning.databasePrefix" must be 1 to 8 lowercase letters, numbers or hyphens'
      );
    }

    if (typeof maxMinutes !== 'number' || !(maxMinutes > 0)) {
      throw new Error('"provisioning.maxMinutes" must be a number above 0');
    }

    const { directory, providerOptions, setUp, tearDown } =
      config.uploads as PluginConfig['uploads'];
    if (typeof directory !== 'string' || directory === '') {
      throw new Error('"uploads.directory" must be a path');
    }
    for (const [name, value] of Object.entries({ providerOptions, setUp, tearDown })) {
      if (value !== undefined && typeof value !== 'function') {
        throw new Error(`"uploads.${name}" must be a function`);
      }
    }

    if (!Number.isInteger(config.maxConnections) || Number(config.maxConnections) < 1) {
      throw new Error('"maxConnections" must be a whole number, and at least 1');
    }

    const { separateMemory } = config;
    if (
      !Array.isArray(separateMemory) ||
      !separateMemory.every((name) => typeof name === 'string' && NAMESPACE_RE.test(name))
    ) {
      throw new Error('"separateMemory" must be a list of names such as "plugin::my-plugin"');
    }
    const { backgroundWork, pathsWithoutTenant } = config;
    const isMethodList = (value: unknown) =>
      Array.isArray(value) && value.length > 0 && value.every((name) => typeof name === 'string');
    if (
      !isRecord(backgroundWork) ||
      !Object.entries(backgroundWork).every(
        ([uid, allowed]) =>
          (PLUGIN_RE.test(uid) && allowed === true) ||
          (SERVICE_RE.test(uid) && isMethodList(allowed))
      )
    ) {
      throw new Error(
        `"backgroundWork" must have plugins, such as { 'plugin::my-plugin': true }, or lists of methods for a service, such as { 'plugin::my-plugin.log': ['create'] }`
      );
    }
    if (
      !Array.isArray(pathsWithoutTenant) ||
      !pathsWithoutTenant.every((path) => typeof path === 'string' && PATH_RE.test(path))
    ) {
      throw new Error('"pathsWithoutTenant" must be a list of paths, such as "/health"');
    }
    const { allowedPrivateHosts } = config;
    if (!Array.isArray(allowedPrivateHosts) || !allowedPrivateHosts.every(isHost)) {
      throw new Error(
        '"allowedPrivateHosts" must be a list of hostnames or IP addresses, without a protocol or port'
      );
    }
    if (separateMemory.includes('plugin::strapi-tenanted')) {
      throw new Error('"separateMemory" can\'t have "plugin::strapi-tenanted" in it');
    }

    if (typeof config.rootSessionHours !== 'number' || !(config.rootSessionHours > 0)) {
      throw new Error('"rootSessionHours" must be a number above 0');
    }

    // Not 0, because then a mistake could not be undone
    if (!Number.isInteger(config.keepDeletedForDays) || Number(config.keepDeletedForDays) < 1) {
      throw new Error('"keepDeletedForDays" must be a whole number of days, and at least 1');
    }
  },
};

export default config;
