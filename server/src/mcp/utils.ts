import { errors } from '@strapi/utils';

import { getService } from '../utils/get-service';

import type { Core } from '@strapi/strapi';

/** Wraps a plain object into the dual-representation MCP tool return value (text + structuredContent). */
export const ok = <T extends Record<string, unknown>>(structuredContent: T) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(structuredContent) }],
  structuredContent,
});

/**
 * Asserts that an MCP request came in on a control hostname.
 *
 * Tools are registered for the whole app, so every tenant's MCP server has them as well. They are
 * hidden there, because nobody at a tenant has the permissions. But a tenant's super admin can give
 * themselves any permission, so that alone is not enough. This is the same rule as the `is-control`
 * policy on the HTTP routes.
 */
export const assertControl = (strapi: Core.Strapi): void => {
  if (!getService(strapi, 'tenancy').isControl()) {
    throw new errors.ForbiddenError('Tenants can only be managed on the control hostname.');
  }
};
