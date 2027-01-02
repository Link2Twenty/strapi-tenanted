import { ALWAYS_ON } from '../utils/always-on';
import { decryptJson } from '../utils/encryption';
import { checkField, RequestError } from '../utils/errors';
import { getService } from '../utils/get-service';
import { startsEarlier } from '../utils/starts-earlier';
import { isRecord } from '../utils/validation';

import type { Core } from '@strapi/strapi';
import type { ConfigOverrides } from '../utils/validation';
import type { Tenant } from './registry';

export const USERS_JWT_SECRET = 'plugin::users-permissions.jwtSecret';

// Strapi reads these once, when it starts, and it only starts once for all tenants
const STARTUP_SECTIONS = ['server', 'database', 'middlewares', 'features'];
const PLUGIN_SECTION = 'plugin::strapi-tenanted';
// The rest of the admin config is either read at startup too, or comes from the hostname
const ADMIN_KEYS = ['apiToken', 'forgotPassword', 'secrets', 'transfer'];
// Only the name of a package, because a path could load any file on the server
const PACKAGE_RE = /^(@[a-z0-9-][a-z0-9-._]*\/)?[a-z0-9-][a-z0-9-._]*$/;

// With these, the usual email provider starts a program instead of connecting to a server
const PROGRAM_OPTIONS = ['sendmail', 'path', 'args'];
// What a template can fill in. Anything else between these brackets is code, which would run
const PLACEHOLDER_RE = /<%=\s*[\w.]+\s*%>/g;

/** Finds an option that starts a program, also if it is in the address of an email server */
const findProgramOption = (value: unknown): string | undefined => {
  if (typeof value === 'string') {
    if (!URL.canParse(value)) return undefined;
    const names = [...new URL(value).searchParams.keys()];
    return names.find((name) => PROGRAM_OPTIONS.includes(name));
  }
  if (typeof value !== 'object' || value === null) return undefined;
  for (const [key, inner] of Object.entries(value)) {
    const found = PROGRAM_OPTIONS.includes(key) ? key : findProgramOption(inner);
    if (found) return found;
  }
  return undefined;
};

const hasCode = (value: unknown): boolean =>
  typeof value === 'string'
    ? value.replace(PLACEHOLDER_RE, '').includes('<%')
    : typeof value === 'object' && value !== null && Object.values(value).some(hasCode);

const read = (config: unknown, name: string): unknown =>
  name
    .split('.')
    .reduce<unknown>((value, key) => (isRecord(value) ? value[key] : undefined), config);

/** Puts one object on top of another. Lists are replaced as a whole */
const merge = (base: unknown, changes: unknown): unknown => {
  if (!isRecord(base) || !isRecord(changes)) return changes;
  const merged = { ...base };
  for (const [key, value] of Object.entries(changes)) merged[key] = merge(base[key], value);
  return merged;
};

/** Changes only what is sent, and removes what is sent as null, as in a JSON Merge Patch (RFC 7396) */
const patch = (base: unknown, changes: unknown): unknown => {
  if (!isRecord(changes)) return changes;
  const patched = isRecord(base) ? { ...base } : {};
  for (const [key, value] of Object.entries(changes)) {
    const next = value === null ? undefined : patch(patched[key], value);
    // An object with nothing left in it would still count as a setting
    if (next === undefined || (isRecord(next) && Object.keys(next).length === 0)) {
      delete patched[key];
    } else {
      patched[key] = next;
    }
  }
  return patched;
};

const listPaths = (value: unknown, path = ''): string[] =>
  isRecord(value)
    ? Object.entries(value).flatMap(([key, inner]) =>
        listPaths(inner, path ? `${path}.${key}` : key)
      )
    : [path];

/**
 * Settings that a tenant has instead of the shared ones in the config folder, such as the salt of the
 * API tokens that they already have, or their own email account.
 */
const createOverrides = ({ strapi }: { strapi: Core.Strapi }) => {
  const registry = getService(strapi, 'registry');
  // The registry makes new objects when it reads the list again, so this never gets out of date
  const decrypted = new WeakMap<Tenant, ConfigOverrides>();

  const getAll = (tenant: Tenant): ConfigOverrides => {
    if (!tenant.config) return {};
    let config = decrypted.get(tenant);
    if (!config) {
      config = decryptJson<ConfigOverrides>(strapi, tenant.config);
      decrypted.set(tenant, config);
    }
    return config;
  };

  const assertSection = (name: string, value: unknown) => {
    const refuse = (reason: string) => {
      throw new RequestError(400, `"config" can't change "${name}". ${reason}`);
    };
    if (STARTUP_SECTIONS.includes(name)) refuse('Strapi reads it once, for all tenants together');
    if (name === 'plugin::upload') refuse('Send "storage" to choose where files go');
    // A misspelled section would otherwise be ignored
    if (name === PLUGIN_SECTION || !strapi.config.has(name)) {
      refuse('There is no such section in the config folder of this app');
    }
    if (!isRecord(value)) refuse('It must be an object');
  };

  /**
   * Strapi reads config/plugins once as well, but a plugin can be turned off for a tenant. This only looks
   * at the ones that were sent, because one from before can have been uninstalled since.
   */
  const assertPlugins = (plugins: unknown, sent: unknown) => {
    if (plugins === undefined) return;
    if (!isRecord(plugins)) throw new RequestError(400, '"config.plugins" must be an object');
    for (const [name, settings] of Object.entries(plugins)) {
      if (!isRecord(sent) || !Object.hasOwn(sent, name)) continue;
      const refuse = (reason: string) => {
        throw new RequestError(400, `"config" can't change "plugins.${name}". ${reason}`);
      };
      if (ALWAYS_ON.includes(name)) refuse('It has to be on for every tenant');
      if (!Object.hasOwn(strapi.plugins, name)) refuse('This app has no such plugin on its server');
      if (
        !isRecord(settings) ||
        Object.keys(settings).some((key) => key !== 'enabled') ||
        typeof settings.enabled !== 'boolean'
      ) {
        refuse(
          `It can only have "enabled", which is true or false. Other settings go in "plugin::${name}"`
        );
      }
      if (startsEarlier(strapi, name)) {
        refuse(
          'It starts before strapi-tenanted, so it could go on working for this tenant. Put strapi-tenanted first in config/plugins'
        );
      }
    }
  };

  const assertAllowed = (config: ConfigOverrides) => {
    for (const [name, value] of Object.entries(config)) {
      if (name !== 'plugins') assertSection(name, value);
    }

    const admin = Object.keys((config.admin as object) ?? {});
    const refused = admin.find((key) => !ADMIN_KEYS.includes(key));
    if (refused) {
      throw new RequestError(
        400,
        `"config" can't change "admin.${refused}". In "admin", only ${ADMIN_KEYS.join(', ')} can be different for a tenant`
      );
    }

    const provider = read(config, 'plugin::email.provider');
    if (provider !== undefined && !(typeof provider === 'string' && PACKAGE_RE.test(provider))) {
      throw new RequestError(400, '"plugin::email.provider" must be the name of a package');
    }

    const option = findProgramOption(read(config, 'plugin::email.providerOptions'));
    if (option) {
      throw new RequestError(
        400,
        `"config" can't change "${option}" in "plugin::email.providerOptions", because it can start a program on the server`
      );
    }
    if (hasCode(read(config, 'admin.forgotPassword'))) {
      throw new RequestError(
        400,
        '"admin.forgotPassword" can only have placeholders such as "<%= url %>", and no other code'
      );
    }
  };

  /** With the same secret, a visitor who signs in at one tenant would be signed in at the other as well */
  const assertOwnSecret = (config: ConfigOverrides, tenantId: string) => {
    const secret = read(config, USERS_JWT_SECRET);
    if (secret === undefined) return;
    if (typeof secret !== 'string' || secret === '') {
      throw new RequestError(400, `"${USERS_JWT_SECRET}" must be text`);
    }

    const shared = getService(strapi, 'tenancy').runAsStrapi(() => [
      strapi.config.get(USERS_JWT_SECRET),
      strapi.config.get('admin.auth.secret'),
    ]);
    const others = registry
      .list()
      .filter(({ id }) => id !== tenantId)
      .map((tenant) => read(getAll(tenant), USERS_JWT_SECRET));
    if ([...shared, ...others].includes(secret)) {
      throw new RequestError(
        409,
        `This app or another tenant already uses that "${USERS_JWT_SECRET}", so a visitor's token would work at both. Leave it out to get a new one, which signs this tenant's visitors out`
      );
    }
  };

  return {
    /** The plugins that can be turned off for a tenant */
    listPlugins: (): { name: string; displayName: string }[] =>
      Object.keys(strapi.plugins)
        .filter((name) => !ALWAYS_ON.includes(name) && !startsEarlier(strapi, name))
        .map((name) => ({
          name,
          displayName: strapi.config.get(`enabledPlugins.${name}.info.displayName`) ?? name,
        })),

    listDisabledPlugins: ({ plugins }: ConfigOverrides): string[] =>
      isRecord(plugins)
        ? Object.keys(plugins)
            .filter((name) => read(plugins[name], 'enabled') === false)
            .sort()
        : [],

    /** The settings after a change, which is what the tenant had with what was sent on top */
    change(tenantId: string, current: ConfigOverrides, changes: ConfigOverrides): ConfigOverrides {
      const config = patch(current, changes) as ConfigOverrides;
      checkField('config', () => {
        assertPlugins(config.plugins, changes.plugins);
        assertAllowed(config);
        assertOwnSecret(config, tenantId);
      });
      return config;
    },

    /** Which settings there are, because their values can be secret */
    listPaths: (config: ConfigOverrides): string[] =>
      Object.keys(config).length === 0 ? [] : listPaths(config).sort(),

    /** Whether the tenant's settings can be decrypted. If not, nothing works for them */
    canRead(tenant: Tenant): boolean {
      try {
        getAll(tenant);
        return true;
      } catch {
        return false;
      }
    },

    /** What the tenant has for a setting, if it is their own */
    get: (tenant: Tenant, name: string): unknown => read(getAll(tenant), name),

    /** Puts what the tenant has on top of the shared value */
    apply(tenant: Tenant, name: string, value: unknown): unknown {
      const own = read(getAll(tenant), name);
      return own === undefined ? value : merge(value, own);
    },
  };
};

export type Overrides = ReturnType<typeof createOverrides>;

export default createOverrides;
