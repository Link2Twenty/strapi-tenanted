import type { Core } from '@strapi/strapi';
import type { Context } from 'koa';

type AdminRoute = { handler: unknown };
type StartupLogger = { logStats(): void; logFirstStartupMessage?(): void };

const COMMAND = 'STRAPI_TENANT=control npx strapi admin:create-user';

/**
 * Turns off the page that makes the first visitor of an empty admin panel its super admin. On a
 * control hostname, that visitor would get access to every tenant.
 */
export const disableFirstAdminPage = (strapi: Core.Strapi) => {
  const { routes } = strapi.admin.routes.admin as unknown as { routes?: AdminRoute[] };
  const route = routes?.find(({ handler }) => handler === 'authentication.registerAdmin');
  if (!route) throw new Error("strapi-tenanted can't find Strapi's route for the first admin user");

  route.handler = (ctx: Context) => ctx.throw(403, `Create the first user with "${COMMAND}"`);

  // When there is no user yet, Strapi ends its start message with a link to that page
  const startupLogger = strapi.startupLogger as unknown as StartupLogger;
  if (!startupLogger.logFirstStartupMessage) return;
  startupLogger.logFirstStartupMessage = () => {
    startupLogger.logStats();
    console.log(`Create the first root user with this command:\n\n  ${COMMAND}\n`);
  };
};
