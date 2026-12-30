import crypto from 'node:crypto';

import type { Core } from '@strapi/strapi';
import type { Context } from 'koa';

type CookieConfig = {
  name?: string;
  path?: string;
  domain?: string;
  secure?: boolean;
  sameSite?: 'lax' | 'strict' | 'none';
};

const REFRESH_COOKIE_NAME = 'strapi_admin_refresh';

/** The path of a URL from Strapi's config, without a slash at the end */
export const getConfigPath = (strapi: Core.Strapi, key: string): string =>
  new URL(strapi.config.get<string>(key)).pathname.replace(/\/+$/, '');

/**
 * Signs a user in to the admin panel the way that Strapi's single sign-on does.
 *
 * @param metadata - stays with the session, also when Strapi replaces its token
 * @param endsAt - when they have to sign in again, whatever they do until then
 */
export const createAdminSession = async (
  strapi: Core.Strapi,
  ctx: Context,
  userId: string | number,
  { metadata, endsAt }: { metadata: Record<string, unknown>; endsAt: Date }
): Promise<void> => {
  const sessions = strapi.sessionManager('admin');
  const refresh = await sessions.generateRefreshToken(String(userId), crypto.randomUUID(), {
    type: 'session',
    metadata,
  });
  // Strapi has one setting for how long sessions last, which is for everyone
  if (endsAt < new Date(refresh.absoluteExpiresAt)) {
    await strapi.db.query('admin::session').update({
      where: { sessionId: refresh.sessionId },
      data: { absoluteExpiresAt: endsAt },
    });
  }
  const access = await sessions.generateAccessToken(refresh.token);
  if ('error' in access) throw new Error('Could not create an access token');

  const cookie = strapi.config.get<CookieConfig>('admin.auth.cookie') ?? {};
  const options = {
    secure: cookie.secure ?? (process.env.NODE_ENV === 'production' && ctx.request.secure),
    domain: cookie.domain ?? strapi.config.get<string | undefined>('admin.auth.domain'),
    sameSite: cookie.sameSite ?? 'lax',
    overwrite: true,
  };
  ctx.cookies.set(REFRESH_COOKIE_NAME, refresh.token, {
    ...options,
    httpOnly: true,
    path: cookie.path ?? `${getConfigPath(strapi, 'server.absoluteUrl')}/admin`,
  });
  // The admin panel reads this one
  ctx.cookies.set(cookie.name ?? 'jwtToken', access.token, {
    ...options,
    httpOnly: false,
    path: cookie.path ?? (getConfigPath(strapi, 'admin.absoluteUrl') || '/'),
  });
};
