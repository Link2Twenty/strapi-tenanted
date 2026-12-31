import type { Core } from '@strapi/strapi';

type AdminRoute = { handler: unknown; config?: { policies?: unknown[] } };

/**
 * Keeps Strapi's diagnostic snapshot for the root user. It has most of the config folder in it. Strapi
 * leaves out what looks like a secret, but it can't know them all, such as this plugin's `internalKey`.
 * Normally only the owner of the server can see it, but here every tenant has super admins.
 */
export const isolateDiagnostics = (strapi: Core.Strapi) => {
  const { routes } = strapi.admin.routes.admin as unknown as { routes?: AdminRoute[] };
  const route = routes?.find(({ handler }) => handler === 'admin.debugDump');
  if (!route) throw new Error("strapi-tenanted can't find Strapi's route for diagnostics");

  route.config = {
    ...route.config,
    policies: ['plugin::strapi-tenanted.is-control', ...(route.config?.policies ?? [])],
  };
};
