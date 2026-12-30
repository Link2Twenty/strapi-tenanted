import type { Core } from '@strapi/strapi';

/** Leaves a trace of who asked for a change to a tenant */
export const logChange = (strapi: Core.Strapi, who: string, action: string, id: string): void => {
  strapi.log.info(`[strapi-tenanted] ${who} asked to ${action} the tenant "${id}"`);
};
