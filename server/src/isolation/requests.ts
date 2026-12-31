import crypto from 'node:crypto';

import { TenantNotReadyError } from '../utils/errors';

import type { Core } from '@strapi/strapi';
import type { PluginConfig } from '../config';
import type { Tenancy } from '../services/tenancy';

type Middleware = Parameters<Core.Strapi['server']['app']['use']>[0];

// Load balancers call this by IP address, and it doesn't use the database
const HEALTH_CHECK_PATH = '/_health';

// For callers in the same network. They reach Strapi by a name such as "strapi", which says nothing
// about the tenant, and `fetch` doesn't let them send another Host.
export const ID_HEADER = 'x-strapi-tenant';
// Separate from the id, because its value usually comes from a visitor. So it can't name the control
// database, whatever they send.
export const HOST_HEADER = 'x-strapi-tenant-host';
export const KEY_HEADER = 'x-strapi-tenant-key';
/** For requests that this process sends to itself. Nobody else has it */
export const OWN_KEY = crypto.randomBytes(32).toString('hex');

const hash = (value: string) => crypto.createHash('sha256').update(value).digest();
const isSame = (a: string, b: string) => crypto.timingSafeEqual(hash(a), hash(b));

/** Runs each request as the tenant that it is for, or in the control database */
export const createTenantMiddleware = (
  strapi: Core.Strapi,
  tenancy: Tenancy,
  { internalKey, pathsWithoutTenant }: Pick<PluginConfig, 'internalKey' | 'pathsWithoutTenant'>
): Middleware => {
  const openPaths = new Set([HEALTH_CHECK_PATH, ...pathsWithoutTenant]);
  const keys = internalKey === undefined ? [OWN_KEY] : [OWN_KEY, internalKey];

  return async (ctx, next) => {
    // Without a tenant, and not in the control database either, so any query is refused
    if (openPaths.has(ctx.path)) return next();

    const id = ctx.get(ID_HEADER);
    const host = ctx.get(HOST_HEADER);
    const isNamed = Boolean(id || host);
    const hasKey = isNamed && keys.some((key) => isSame(ctx.get(KEY_HEADER), key));
    const isInternal = isNamed && (hasKey || internalKey !== undefined);

    if (isInternal) {
      // Every tenant has the same URL here, so a cache has to look at these as well
      ctx.vary([ID_HEADER, HOST_HEADER]);
      if (!hasKey) {
        ctx.set('Cache-Control', 'no-store');
        return ctx.forbidden(`${KEY_HEADER} is missing or wrong`);
      }
      if (id && host) return ctx.badRequest(`Send either ${ID_HEADER} or ${HOST_HEADER}`);
      // Nothing after this needs it, so it can't end up in a log
      delete ctx.req.headers[KEY_HEADER];
    }

    const isControl = isInternal
      ? tenancy.isControlId(id)
      : tenancy.isControlHostname(ctx.hostname);
    if (isControl) return tenancy.runRequest(undefined, ctx.res, next);

    const findTenant = () => {
      if (!isInternal) return tenancy.findByHostname(ctx.hostname);
      return id ? tenancy.findById(id) : tenancy.findByAnyHostname(host.replace(/:\d+$/, ''));
    };
    const tenant = await findTenant();
    if (!tenant || tenant.state === 'deleted' || tenant.state === 'purging') {
      return ctx.notFound(isInternal ? 'Unknown tenant' : 'Unknown host');
    }
    if (tenant.state === 'paused') return ctx.serviceUnavailable('This site is paused');
    if (tenant.state !== 'ready') return ctx.serviceUnavailable('This site is being set up');

    try {
      await tenancy.assertMigrated(tenant);
    } catch (error) {
      if (!(error instanceof TenantNotReadyError)) throw error;
      strapi.log.error(`[strapi-tenanted] ${error.message}`);
      return ctx.serviceUnavailable('This site is being updated');
    }

    return tenancy.runRequest(tenant, ctx.res, next);
  };
};

export const isolateRequests = (strapi: Core.Strapi, tenancy: Tenancy) => {
  const config = strapi.config.get<PluginConfig>('plugin::strapi-tenanted');
  // First in line, so that every other middleware already runs as the tenant
  strapi.server.app.middleware.unshift(createTenantMiddleware(strapi, tenancy, config));
};
