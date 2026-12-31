import type { Core } from '@strapi/strapi';

const DOMAIN_SETTINGS = ['admin.auth.domain', 'admin.auth.cookie.domain'];

/**
 * Refuses a domain for the admin panel's cookies. Browsers would then send them to every hostname under
 * it. One of them holds the token of whoever is signed in, and scripts can read it, so a page of one
 * tenant could take over the admins of another, or the root user.
 */
export const refuseSharedCookies = (strapi: Core.Strapi) => {
  const setting = DOMAIN_SETTINGS.find((name) => strapi.config.get(name));
  if (!setting) return;
  throw new Error(
    `strapi-tenanted doesn't work with "${setting}" in config/admin, because tenants could then use each other's sign-ins, and the root user's. Remove it`
  );
};
