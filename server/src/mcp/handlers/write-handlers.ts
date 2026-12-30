import { getService } from '../../utils/get-service';
import { logChange } from '../../utils/log-change';
import { sanitizeTenant } from '../sanitizers/sanitize-tenant';
import { ok } from '../utils';

import type { Core } from '@strapi/strapi';
import type { z } from '@strapi/utils';
import type { TenantDetails } from '../../services/provisioner';
import type {
  tenantIdInputSchema,
  tenantsCreateInputSchema,
  tenantsUpdateHostnamesInputSchema,
} from '../schemas/input-schemas';
import type { McpContext } from '../types';

/** Leaves the same trace in the log as the HTTP API, and returns the tenant the way every tool does. */
const finish = async (
  strapi: Core.Strapi,
  context: McpContext,
  action: string,
  tenant: TenantDetails
) => {
  const { id } = context.user;
  const owner = await strapi.db.query('admin::user').findOne({ where: { id }, select: ['email'] });
  logChange(strapi, `${owner?.email ?? `The admin user ${id}`} (over MCP)`, action, tenant.id);
  return ok({ data: sanitizeTenant(tenant) });
};

/**
 * `tenants_create`: adds a tenant and starts setting it up in the background.
 *
 * Drops the registration token that the service can return. The input has no `admin`, so there is
 * none, and there must not be one in the conversation if that ever changes.
 */
export const createTenantsCreateHandler =
  (strapi: Core.Strapi, context: McpContext) =>
  async ({ args }: { args: z.infer<typeof tenantsCreateInputSchema> }) => {
    const { tenant } = await getService(strapi, 'provisioner').create(args);
    return finish(strapi, context, 'create', tenant);
  };

/** `tenants_retry`: continues with a tenant that failed or was interrupted. */
export const createTenantsRetryHandler =
  (strapi: Core.Strapi, context: McpContext) =>
  async ({ args }: { args: z.infer<typeof tenantIdInputSchema> }) =>
    finish(strapi, context, 'retry', await getService(strapi, 'provisioner').retry(args.id));

/** `tenants_update_hostnames`: replaces what is sent, and leaves the rest as it is. */
export const createTenantsUpdateHostnamesHandler =
  (strapi: Core.Strapi, context: McpContext) =>
  async ({ args }: { args: z.infer<typeof tenantsUpdateHostnamesInputSchema> }) => {
    const { id, ...changes } = args;
    const tenant = await getService(strapi, 'provisioner').update(id, changes);
    return finish(strapi, context, 'change the hostnames of', tenant);
  };

/** `tenants_pause`, `tenants_resume` and `tenants_restore`: the parts of the lifecycle with an undo. */
export const createTenantsLifecycleHandler =
  (action: 'pause' | 'resume' | 'restore') =>
  (strapi: Core.Strapi, context: McpContext) =>
  async ({ args }: { args: z.infer<typeof tenantIdInputSchema> }) =>
    finish(strapi, context, action, await getService(strapi, 'lifecycle')[action](args.id));
