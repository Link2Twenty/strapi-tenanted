import type { Core } from '@strapi/strapi';

/** The shape that `strapi.ai.mcp.registerTool()` accepts */
export type TenantMcpTool = Parameters<Core.Strapi['ai']['mcp']['registerTool']>[0];

/** What Strapi gives a handler about the request, such as the owner of the Admin token */
export type McpContext = Parameters<TenantMcpTool['createHandler']>[1];
