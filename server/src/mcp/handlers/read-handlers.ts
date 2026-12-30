import { getService } from '../../utils/get-service';
import { sanitizeTenant } from '../sanitizers/sanitize-tenant';
import { ok } from '../utils';

import type { Core } from '@strapi/strapi';
import type { z } from '@strapi/utils';
import type { tenantIdInputSchema, tenantsListInputSchema } from '../schemas/input-schemas';

const DEFAULT_PAGE_SIZE = 25;

/** `tenants_list`: paginated, filtered listing of tenants. */
export const createTenantsListHandler =
  (strapi: Core.Strapi) =>
  async ({ args }: { args: z.infer<typeof tenantsListInputSchema> }) => {
    const { status, search, page = 1, pageSize = DEFAULT_PAGE_SIZE } = args;
    const text = search?.toLowerCase();

    const tenants = (await getService(strapi, 'provisioner').list()).filter(
      (tenant) =>
        (status === undefined || tenant.status === status) &&
        (text === undefined ||
          [tenant.id, tenant.hostname, ...tenant.associatedHostnames].some((name) =>
            name.includes(text)
          ))
    );

    return ok({
      results: tenants.slice((page - 1) * pageSize, page * pageSize).map(sanitizeTenant),
      pagination: {
        page,
        pageSize,
        pageCount: Math.ceil(tenants.length / pageSize),
        total: tenants.length,
      },
    });
  };

/** `tenants_check_health`: the tenants that do not work. */
export const createTenantsCheckHealthHandler = (strapi: Core.Strapi) => async () =>
  ok(await getService(strapi, 'health').check());

/** `tenants_get`: one tenant by its id. */
export const createTenantsGetHandler =
  (strapi: Core.Strapi) =>
  async ({ args }: { args: z.infer<typeof tenantIdInputSchema> }) =>
    ok({ data: sanitizeTenant(await getService(strapi, 'provisioner').find(args.id)) });
