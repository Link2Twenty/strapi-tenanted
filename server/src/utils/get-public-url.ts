import type { Core } from '@strapi/strapi';

/** The `url` from config/server, if it is a whole address and not just a path */
export const getPublicUrl = (strapi: Core.Strapi): string | undefined => {
  const url = strapi.config.get<string | undefined>('server.url');
  return url && /^https?:\/\//.test(url) ? url : undefined;
};
