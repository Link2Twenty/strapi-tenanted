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
const ownSecret = crypto.randomBytes(32);
/**
 * For requests that this process sends to itself. It only works for one tenant, because another program on
 * this machine could get to see it: Node.js doesn't say which port a request goes to. All that it can do with
 * it is name the same tenant, and their hostname does that as well.
 */
export const createOwnKey = (id: string): string =>
  crypto.createHmac('sha256', ownSecret).update(id).digest('hex');

const hash = (value: string) => crypto.createHash('sha256').update(value).digest();
const isSame = (a: string, b: string) => crypto.timingSafeEqual(hash(a), hash(b));

// Anyone can send any hostname, so don't go on forever
const MAX_HINTS = 10;

/** Helps someone who opens "localhost" while they try the plugin. On a real server, this happens all day */
const createHints = (strapi: Core.Strapi, controlHostnames: string[]) => {
  const given = new Set<string>();
  return (hostname: string) => {
    if (process.env.NODE_ENV !== 'development') return;
    if (given.has(hostname) || given.size >= MAX_HINTS) return;
    given.add(hostname);
    const known = controlHostnames.map((name) => JSON.stringify(name)).join(' or ');
    strapi.log.warn(
      `[strapi-tenanted] ${JSON.stringify(hostname)} doesn't belong to a tenant, so it gets a 404. The root user signs in at ${known}, and finds the hostnames of tenants there`
    );
  };
};

/** Runs each request as the tenant that it is for, or in the control database */
export const createTenantMiddleware = (
  strapi: Core.Strapi,
  tenancy: Tenancy,
  {
    internalKey,
    pathsWithoutTenant,
    controlHostnames,
  }: Pick<PluginConfig, 'internalKey' | 'pathsWithoutTenant' | 'controlHostnames'>
): Middleware => {
  const openPaths = new Set([HEALTH_CHECK_PATH, ...pathsWithoutTenant]);
  const giveHint = createHints(strapi, controlHostnames);
  const isKey = (key: string, id: string) =>
    (internalKey !== undefined && isSame(key, internalKey)) ||
    (id !== '' && isSame(key, createOwnKey(id)));

  return async (ctx, next) => {
    // Without a tenant, and not in the control database either, so any query is refused
    if (openPaths.has(ctx.path)) return next();

    const id = ctx.get(ID_HEADER);
    const host = ctx.get(HOST_HEADER);
    const isNamed = Boolean(id || host);
    const hasKey = isNamed && isKey(ctx.get(KEY_HEADER), id);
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
      if (!tenant && !isInternal) giveHint(ctx.hostname);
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
