import { z } from '@strapi/utils';

import { TENANT_STATES } from '../../services/registry';
import { MAX_ID_LENGTH, TENANT_ID_RE } from '../../utils/validation';

// Enforced here as well as in the service, so the agent is corrected before the call is made
const tenantIdSchema = z
  .string()
  .max(MAX_ID_LENGTH)
  .regex(TENANT_ID_RE, 'Use lowercase letters, numbers and single hyphens.')
  .describe(
    `Tenant id, such as "acme". Up to ${MAX_ID_LENGTH} lowercase letters, numbers and single hyphens. It is not a hostname.`
  );

const hostnameSchema = z
  .string()
  .min(1)
  .describe(
    'Where the tenant\'s Strapi is, such as "cms.acme.com", without a protocol or port. Links in emails use this one.'
  );

const associatedHostnamesSchema = z
  .array(z.string().min(1))
  .describe(
    'Other hostnames that belong to the tenant, such as the one of their website: ["app.acme.com"]. Without a protocol or port. They are only for looking the tenant up, and Strapi does not answer on them.'
  );

export const tenantsListInputSchema = z.object({
  status: z.enum(TENANT_STATES).optional().describe('Only return tenants with this status.'),
  search: z
    .string()
    .min(1)
    .optional()
    .describe('Case-insensitive substring search on the id and all hostnames.'),
  page: z.number().int().min(1).optional().describe('Page number (1-indexed, default: 1).'),
  pageSize: z
    .number()
    .int()
    .min(1)
    .max(100)
    .optional()
    .describe('Items per page (default: 25, max: 100).'),
});

export const emptyInputSchema = z.object({}).strict();

/** For the tools that only need to know which tenant */
export const tenantIdInputSchema = z.object({ id: tenantIdSchema }).strict();

/** What the HTTP API accepts, but which would put secrets in a conversation */
const SECRET_INPUT_KEYS = ['admin', 'connection', 'storage', 'config'];

/**
 * `tenants_create` input. `.strict()` turns an out-of-scope field into an error rather than a silent
 * no-op, and the custom object error says where that field belongs instead.
 */
export const tenantsCreateInputSchema = z
  .object(
    {
      id: tenantIdSchema.describe(
        `Id for the new tenant, such as "acme". Up to ${MAX_ID_LENGTH} lowercase letters, numbers and single hyphens. It can never be changed.`
      ),
      hostname: hostnameSchema,
      associatedHostnames: associatedHostnamesSchema.optional(),
    },
    {
      error(issue) {
        if (
          issue.code === 'unrecognized_keys' &&
          SECRET_INPUT_KEYS.some((key) => issue.keys.includes(key))
        ) {
          return 'tenants_create does not accept admin, connection, storage or config, because they involve passwords and sign-in links. Invite the first admin user from the admin panel of the tenant, and use the HTTP API for a customer who already has a database or bucket, or who needs settings of their own.';
        }
        return undefined;
      },
    }
  )
  .strict();

/**
 * `tenants_update_hostnames` input. The "at least one of them" rule is enforced in the service, not here:
 * a `.refine()` would turn this into something that the MCP tool registry cannot publish.
 */
export const tenantsUpdateHostnamesInputSchema = z
  .object({
    id: tenantIdSchema,
    hostname: hostnameSchema.optional(),
    associatedHostnames: associatedHostnamesSchema.optional(),
  })
  .strict();
