import type { Core } from '@strapi/strapi';

const FLAG = 'unstableCustomOrder';

/**
 * Refuses Strapi's experimental custom order of entries. It keeps the content types that use it in one
 * list in memory, so turning it on at one tenant also reorders the entries of the others.
 */
export const refuseCustomOrder = (strapi: Core.Strapi) => {
  if (!strapi.features.future.isEnabled(FLAG)) return;
  throw new Error(
    `strapi-tenanted doesn't work with "future.${FLAG}" in config/features, because it would change the order of entries at every tenant. Turn it off`
  );
};
