import crypto from 'node:crypto';

import { ENCRYPTION_KEY, USERS_JWT_SECRET } from '../services/overrides';
import { overrideConfig } from '../utils/override-config';
import { isRecord } from '../utils/validation';

import type { Core } from '@strapi/strapi';
import type { Overrides } from '../services/overrides';
import type { Tenancy } from '../services/tenancy';

const KEY_PAIR_ALGORITHM_RE = /^(RS|ES|PS)/;

export const deriveSecret = (secret: string, tenantUid: string): string =>
  crypto.createHmac('sha256', secret).update(`strapi-tenanted:${tenantUid}`).digest('hex');

/** Changes one value in an object, however deep it is, without changing the object itself */
const changeAt = (value: unknown, path: string[], change: (value: unknown) => unknown): unknown => {
  const [key, ...rest] = path;
  if (key === undefined) return change(value);
  return isRecord(value) ? { ...value, [key]: changeAt(value[key], rest, change) } : value;
};

/**
 * Gives each tenant its own secrets for tokens and cookies, worked out from the ones in the config.
 *
 * User IDs start at 1 in every database. With a shared secret, the token of user 5 at one tenant
 * would sign them in as user 5 at every other tenant. The same goes for a new tenant that gets the id
 * of one that was removed, which is why the secrets don't depend on the id.
 *
 * A tenant can bring the secret that their visitors' tokens were made with. That one is used as it is,
 * and nobody else can have the same one.
 */
export const isolateSecrets = (strapi: Core.Strapi, tenancy: Tenancy, overrides: Overrides) => {
  const { sessionManager } = strapi;

  const forCurrentTenant = <T>(secret: T): T | string => {
    const tenant = tenancy.current();
    return tenant && typeof secret === 'string' ? deriveSecret(secret, tenant.uid) : secret;
  };

  // Users & Permissions reads its secret from the config for every token
  overrideConfig(strapi, (name, value) => {
    if (name !== USERS_JWT_SECRET) return value;
    const tenant = tenancy.current();
    return tenant && overrides.get(tenant, name) ? value : forCurrentTenant(value);
  });

  // Strapi encrypts API tokens with this, and plugins what they store. The plugin encrypts the passwords of
  // everyone's databases with the same one. A customer with a database server of their own can put anything
  // in their database, and Strapi would decrypt it and show it to them.
  overrideConfig(strapi, (name, value) => {
    const isPartOfIt = `${ENCRYPTION_KEY}.`.startsWith(`${name}.`);
    const tenant = tenancy.current();
    if (!isPartOfIt || !tenant?.hasOwnKey || overrides.get(tenant, ENCRYPTION_KEY)) return value;
    const path = ENCRYPTION_KEY.slice(name.length + 1);
    return changeAt(value, path ? path.split('.') : [], forCurrentTenant);
  });

  // Koa signs cookies with these. A session is a cookie with everything that it remembers in it, so with
  // shared keys, someone who signed in at one tenant would be signed in at the others as well.
  const { app } = strapi.server;
  let { keys } = app;
  Object.defineProperty(app, 'keys', {
    configurable: true,
    enumerable: true,
    get: () => (Array.isArray(keys) ? keys.map(forCurrentTenant) : keys),
    set: (value: typeof keys) => {
      keys = value;
    },
  });

  // The session manager is given its secret once, at startup, so look the tenant up when it is read
  const { defineOrigin } = sessionManager;
  sessionManager.defineOrigin = (origin, options) => {
    if (KEY_PAIR_ALGORITHM_RE.test(options.algorithm ?? '')) {
      throw new Error(
        `strapi-tenanted can't tie "${origin}" tokens to a tenant when they are signed with ${options.algorithm}. Use an HS algorithm.`
      );
    }
    defineOrigin(origin, {
      ...options,
      get jwtSecret() {
        const usersSecret =
          origin === 'users-permissions' && strapi.config.get<string>(USERS_JWT_SECRET);
        return usersSecret || forCurrentTenant(options.jwtSecret);
      },
    });
  };
};
