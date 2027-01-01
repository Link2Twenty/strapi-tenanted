import type { Core } from '@strapi/strapi';

/** Whether a plugin starts before this one, which can then only change what the plugin does later */
export const startsEarlier = (strapi: Core.Strapi, name: string): boolean => {
  const names = Object.keys(strapi.plugins);
  return names.includes(name) && names.indexOf(name) < names.indexOf('strapi-tenanted');
};
