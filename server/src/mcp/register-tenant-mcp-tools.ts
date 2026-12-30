import {
  createTenantsCheckHealthHandler,
  createTenantsGetHandler,
  createTenantsListHandler,
} from './handlers/read-handlers';
import {
  createTenantsCreateHandler,
  createTenantsLifecycleHandler,
  createTenantsRetryHandler,
  createTenantsUpdateHostnamesHandler,
} from './handlers/write-handlers';
import {
  emptyInputSchema,
  tenantIdInputSchema,
  tenantsCreateInputSchema,
  tenantsListInputSchema,
  tenantsUpdateHostnamesInputSchema,
} from './schemas/input-schemas';
import {
  tenantOutputDataSchema,
  tenantsHealthOutputSchema,
  tenantsListOutputSchema,
} from './schemas/output-schemas';
import { assertControl } from './utils';

import type { Core } from '@strapi/strapi';
import type { TenantMcpTool } from './types';

// The same permissions as in the admin panel
const ACTIONS = {
  read: 'plugin::strapi-tenanted.tenants.read',
  create: 'plugin::strapi-tenanted.tenants.create',
  update: 'plugin::strapi-tenanted.tenants.update',
  pause: 'plugin::strapi-tenanted.tenants.pause',
  delete: 'plugin::strapi-tenanted.tenants.delete',
};

/**
 * The MCP tools for managing tenants.
 *
 * Two things that the root user can do are missing on purpose. Deleting a tenant affects a whole
 * customer and is rare, so a person does that on the Tenants page. Signing in to a tenant would put a
 * working sign-in link in a conversation.
 */
const TENANT_MCP_TOOLS = [
  {
    name: 'tenants_list',
    title: 'Tenants: list tenants',
    description:
      'List the tenants (customers) of this Strapi app with pagination, and a status filter and search. Each tenant has its own database, files and hostnames. To find out which tenant a hostname belongs to, pass it as `search`.',
    auth: { policies: [{ action: ACTIONS.read }] },
    resolveInputSchema: () => tenantsListInputSchema,
    resolveOutputSchema: () => tenantsListOutputSchema,
    createHandler: createTenantsListHandler,
  },
  {
    name: 'tenants_get',
    title: 'Tenants: get tenant',
    description:
      'Get a single tenant by its id, with its status and, if setting it up failed, the reason in `error`. Use tenants_list with `search` if you only know a hostname.',
    auth: { policies: [{ action: ACTIONS.read }] },
    resolveInputSchema: () => tenantIdInputSchema,
    resolveOutputSchema: () => tenantOutputDataSchema,
    createHandler: createTenantsGetHandler,
  },
  {
    name: 'tenants_check_health',
    title: 'Tenants: find problems',
    description:
      'Check every tenant, and return the ones that do not work with the reason: the database cannot be reached, it does not match this version of the app, or setting the tenant up failed. Start here when someone says that a site is down. This opens a connection to every database, so do not call it in a loop.',
    auth: { policies: [{ action: ACTIONS.read }] },
    resolveInputSchema: () => emptyInputSchema,
    resolveOutputSchema: () => tenantsHealthOutputSchema,
    createHandler: createTenantsCheckHealthHandler,
  },
  {
    name: 'tenants_create',
    title: 'Tenants: create tenant',
    description:
      'Create a tenant with a database and a place for files of its own. Existing tenants are not affected.\n\nThis returns straight away with the status "provisioning". Setting it up takes a few seconds, so call tenants_get until the status is "ready" or "failed" before you say that it worked.\n\nThe `id` can never be changed, so confirm it with the user first. The hostnames also need DNS records and certificates, which this tool does not create.\n\nNobody is invited to the new tenant. Tell the user to open it from the Tenants page in the admin panel, and to invite its first admin user there.',
    auth: { policies: [{ action: ACTIONS.create }] },
    resolveInputSchema: () => tenantsCreateInputSchema,
    resolveOutputSchema: () => tenantOutputDataSchema,
    createHandler: createTenantsCreateHandler,
  },
  {
    name: 'tenants_retry',
    title: 'Tenants: retry setting up a tenant',
    description:
      'Continue setting up a tenant with the status "failed". Read its `error` with tenants_get first: trying again only helps if the cause is gone. This returns straight away with the status "provisioning", so call tenants_get to see how it went.',
    auth: { policies: [{ action: ACTIONS.create }] },
    resolveInputSchema: () => tenantIdInputSchema,
    resolveOutputSchema: () => tenantOutputDataSchema,
    createHandler: createTenantsRetryHandler,
  },
  {
    name: 'tenants_update_hostnames',
    title: 'Tenants: change hostnames',
    description:
      'Change the hostnames of a tenant while it keeps running.\n\nCHANGING `hostname` TAKES THE OLD ADDRESS OF THEIR STRAPI OFFLINE straight away, so confirm it with the user first. `associatedHostnames` REPLACES THE WHOLE LIST. A website that is left out can no longer find its content. To add one, call tenants_get first and send the existing list together with the new one. Omit a field to leave it as it is.\n\nLinks in emails use `hostname`, and admin users have to sign in again on a new one. To undo a change, send the old values again.',
    auth: { policies: [{ action: ACTIONS.update }] },
    resolveInputSchema: () => tenantsUpdateHostnamesInputSchema,
    resolveOutputSchema: () => tenantOutputDataSchema,
    createHandler: createTenantsUpdateHostnamesHandler,
  },
  {
    name: 'tenants_pause',
    title: 'Tenants: pause tenant (takes it offline)',
    description:
      "TAKES THE CUSTOMER'S SITE OFFLINE. Their website content, API and admin panel stop answering straight away, and their scheduled jobs stop. Confirm with the user before pausing, naming the tenant. Nothing is lost, and tenants_resume undoes it.",
    auth: { policies: [{ action: ACTIONS.pause }] },
    resolveInputSchema: () => tenantIdInputSchema,
    resolveOutputSchema: () => tenantOutputDataSchema,
    createHandler: createTenantsLifecycleHandler('pause'),
  },
  {
    name: 'tenants_resume',
    title: 'Tenants: resume tenant',
    description:
      'Bring a paused tenant back online. If the app was updated in the meantime, the status is "provisioning" for a few seconds first. Only works for the status "paused": use tenants_restore for a deleted tenant.',
    auth: { policies: [{ action: ACTIONS.pause }] },
    resolveInputSchema: () => tenantIdInputSchema,
    resolveOutputSchema: () => tenantOutputDataSchema,
    createHandler: createTenantsLifecycleHandler('resume'),
  },
  {
    name: 'tenants_restore',
    title: 'Tenants: restore deleted tenant',
    description:
      'Bring a deleted tenant back with its database, files and hostnames. This is possible until its `purgeAt`. A tenant that was paused when it was deleted comes back paused.\n\nThere is no tool for deleting a tenant. The root user does that on the Tenants page in the admin panel.',
    auth: { policies: [{ action: ACTIONS.delete }] },
    resolveInputSchema: () => tenantIdInputSchema,
    resolveOutputSchema: () => tenantOutputDataSchema,
    createHandler: createTenantsLifecycleHandler('restore'),
  },
] as unknown as TenantMcpTool[];

/**
 * The tenant MCP tools, every handler wrapped in the control-hostname guard.
 *
 * The guard is applied here rather than left to each handler so it is structural: a tool added to the
 * array above cannot forget it. See `assertControl` for what it defends against.
 */
export const buildTenantMcpToolDefinitions = (): TenantMcpTool[] =>
  TENANT_MCP_TOOLS.map(
    (tool) =>
      ({
        ...tool,
        createHandler(strapi, context) {
          const handler = tool.createHandler(strapi, context);
          return async (input) => {
            assertControl(strapi);
            return handler(input);
          };
        },
      }) as TenantMcpTool
  );

/**
 * Registers the tenant MCP tools via `strapi.ai.mcp.registerTool()`.
 * Must be called from the plugin register phase, before the MCP HTTP server starts.
 */
export const registerTenantMcpTools = ({ strapi }: { strapi: Core.Strapi }): void => {
  // No `isEnabled()` gate: registerTool() only stores the definition, and the MCP server never exposes
  // it when disabled.
  for (const tool of buildTenantMcpToolDefinitions()) strapi.ai?.mcp?.registerTool(tool);
};
