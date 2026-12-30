import type { Core } from '@strapi/strapi';
import type { Context } from 'koa';

type AdminRoute = { handler: unknown };

/**
 * Turns off the page that makes the first visitor of an empty admin panel its super admin. On a
 * control hostname, that visitor would get access to every tenant.
 */
export const disableFirstAdminPage = (strapi: Core.Strapi) => {
  const { routes } = strapi.admin.routes.admin as unknown as { routes?: AdminRoute[] };
  const route = routes?.find(({ handler }) => handler === 'authentication.registerAdmin');
  if (!route) throw new Error("strapi-tenanted can't find Strapi's route for the first admin user");

  route.handler = (ctx: Context) =>
    ctx.throw(403, 'Create the first user with "STRAPI_TENANT=control strapi admin:create-user"');
};
