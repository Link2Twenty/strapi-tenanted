import type { TenantDetails } from '../../services/provisioner';

/**
 * Projects a tenant onto the MCP shape.
 *
 * This is an allowlist: every exposed key is named explicitly, so nothing secret can reach an MCP
 * client, including after new fields are added to a tenant. The link that lets the first admin user
 * choose a password is left out on purpose: whoever has it becomes an admin.
 */
export const sanitizeTenant = (tenant: TenantDetails) => ({
  id: tenant.id,
  status: tenant.status,
  hostname: tenant.hostname,
  associatedHostnames: tenant.associatedHostnames,
  error: tenant.error,
  isUnused: tenant.isUnused,
  purgeAt: tenant.purgeAt,
  configPaths: tenant.configPaths,
  disabledPlugins: tenant.disabledPlugins,
  createdAt: new Date(tenant.createdAt).toISOString(),
});
