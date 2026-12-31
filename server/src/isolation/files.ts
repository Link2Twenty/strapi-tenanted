import path from 'node:path';

import range from 'koa-range';
import serveStatic from 'koa-static';

import { overrideConfig } from '../utils/override-config';

import type { Core } from '@strapi/strapi';
import type { Middleware } from 'koa';
import type { Storage } from '../services/storage';
import type { Tenancy } from '../services/tenancy';

type MiddlewareFactory = (config: unknown, context: { strapi: Core.Strapi }) => Middleware;
type Middlewares = {
  extend(uid: string, change: (create: MiddlewareFactory) => MiddlewareFactory): void;
};

const UPLOADS_PATH = '/uploads/';
const FAVICON_PATH = '/favicon.ico';
// The same as Strapi's own public folder
const PUBLIC_MAX_AGE_MS = 60_000;

/** Makes strapi.dirs give the current tenant's public folder, for everything that looks files up there */
export const isolatePublicFolder = (strapi: Core.Strapi, storage: Storage) =>
  overrideConfig(strapi, (name, value) => {
    if (name !== 'dirs' && name !== 'dirs.static.public') return value;

    const folder = storage.getCurrentPublicDir();
    if (!folder) return value;
    if (name === 'dirs.static.public') return folder;
    const dirs = value as Core.Strapi['dirs'];
    return { ...dirs, static: { ...dirs.static, public: folder } };
  });

/** Swaps the upload plugin's provider for a stand-in that finds the current tenant's one */
export const isolateUploads = (strapi: Core.Strapi, storage: Storage) => {
  const plugin = strapi.plugin('upload') as unknown as { provider: Record<string, unknown> };
  const shared = plugin.provider;

  plugin.provider = new Proxy(shared, {
    get(_target, key) {
      const provider = storage.getProvider(shared);
      return Reflect.get(provider, key, provider);
    },
    has: (_target, key) => Reflect.has(storage.getProvider(shared), key),
  });
};

/**
 * Looks for the icon in the tenant's public folder first. Strapi answers this path before it gets to any
 * public folder, so `servePublicFolders` never sees it.
 */
export const isolateFavicon = (strapi: Core.Strapi, tenancy: Tenancy, storage: Storage) => {
  const middlewares = strapi.get('middlewares') as unknown as Middlewares;

  middlewares.extend('strapi::favicon', (create) => (config, context) => {
    const serveShared = create(config, context);
    return (ctx, next) => {
      const tenant = tenancy.current();
      if (!tenant || ctx.path !== FAVICON_PATH) return serveShared(ctx, next);

      const folder = storage.getPublicDir(tenant.id);
      const serveOwn = serveStatic(folder, { index: false, maxage: PUBLIC_MAX_AGE_MS });
      return serveOwn(ctx, async () => serveShared(ctx, next));
    };
  });
};

/** The path that the file system would open, whichever way it was written in the request */
const resolvePath = (requestPath: string): string | undefined => {
  try {
    return path.posix.normalize(decodeURIComponent(requestPath).replaceAll('\\', '/'));
  } catch {
    return undefined;
  }
};

/**
 * Serves each tenant's public folder on its own hostnames. The files that come with the app are still
 * there for everyone, except that uploads never come from the shared folder.
 */
export const servePublicFolders = (
  strapi: Core.Strapi,
  tenancy: Tenancy,
  storage: Storage
): Middleware => {
  const localServer = strapi.config.get<object>('plugin::upload.providerOptions.localServer', {});
  const handlers = new Map<string, { files: Middleware; uploads: Middleware }>();

  const getHandlers = (tenantId: string) => {
    let found = handlers.get(tenantId);
    if (!found) {
      const folder = storage.getPublicDir(tenantId);
      found = {
        files: serveStatic(folder, { index: false, maxage: PUBLIC_MAX_AGE_MS }),
        uploads: serveStatic(folder, { ...localServer, index: false, defer: false }),
      };
      handlers.set(tenantId, found);
    }
    return found;
  };

  return async (ctx, next) => {
    const tenant = tenancy.current();
    if (!tenant || (ctx.method !== 'GET' && ctx.method !== 'HEAD')) return next();

    const requested = resolvePath(ctx.path);
    if (requested === undefined) return ctx.throw(400);

    const { files, uploads } = getHandlers(tenant.id);
    if (requested.toLowerCase().startsWith(UPLOADS_PATH)) {
      // Ends here if there is no such file, so that Strapi doesn't go on to look in the shared folder
      return range(ctx, () => uploads(ctx, async () => {}));
    }
    // API routes don't have an extension, and don't need to wait for the file system
    return path.posix.extname(requested) ? files(ctx, next) : next();
  };
};
