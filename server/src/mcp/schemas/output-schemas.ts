import { z } from '@strapi/utils';

import { TENANT_STATES } from '../../services/registry';

/**
 * The exhaustive set of tenant fields the MCP surface may expose. A field added to a tenant stays
 * invisible to MCP until it is added both here and in `sanitizeTenant`.
 */
const tenantOutputSchema = z.object({
  id: z.string().describe('The canonical identifier of the tenant, such as "acme".'),
  status: z
    .enum(TENANT_STATES)
    .describe(
      'provisioning: being set up or started again, which takes a few seconds. ready: running. failed: could not be set up, see `error`. paused: offline until it is resumed. deleted: offline, and can be restored until `purgeAt`. purging: being removed for good.'
    ),
  hostname: z.string().describe("Where the tenant's Strapi is. Links use this one."),
  associatedHostnames: z
    .array(z.string())
    .describe(
      'Other hostnames that belong to the tenant, such as the one of their website. Only for looking the tenant up: Strapi does not answer on them.'
    ),
  error: z
    .string()
    .nullable()
    .describe(
      'Why the last attempt to set up or remove it failed, or to update it after a change. It keeps running after the last of these.'
    ),
  isUnused: z.boolean().describe('True until the tenant has been ready once.'),
  purgeAt: z
    .string()
    .nullable()
    .describe('Only for deleted tenants: when the database and files are removed for good.'),
  configPaths: z
    .array(z.string())
    .describe(
      'Which settings this tenant has instead of the shared ones, such as "admin.apiToken.salt". The values are never shown.'
    ),
  disabledPlugins: z
    .array(z.string())
    .describe('The names of plugins that are installed, but turned off for this tenant.'),
  createdAt: z.string(),
});

export const tenantsListOutputSchema = z.object({
  results: z.array(tenantOutputSchema),
  pagination: z.object({
    page: z.number(),
    pageSize: z.number(),
    pageCount: z.number(),
    total: z.number(),
  }),
});

export const tenantsHealthOutputSchema = z.object({
  isHealthy: z.boolean().describe('False if at least one tenant has a problem.'),
  tenants: z.number().describe('How many tenants there are.'),
  problems: z.array(
    z.object({
      id: z.string().describe('The tenant, such as "acme".'),
      hostname: z.string(),
      problem: z.string().describe('Why the tenant does not work.'),
    })
  ),
});

/** The output of every tool about one tenant, so an agent can confirm a change without another call */
export const tenantOutputDataSchema = z.object({ data: tenantOutputSchema });
