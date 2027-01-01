import { isolateAddresses } from './isolation/addresses';
import { isolateConfig } from './isolation/config';
import { refuseSharedCookies } from './isolation/cookies';
import { isolateCron } from './isolation/cron';
import { refuseCustomOrder } from './isolation/custom-order';
import { isolateDatabase } from './isolation/database';
import { isolateDiagnostics } from './isolation/diagnostics';
import { isolateFavicon, isolatePublicFolder } from './isolation/files';
import { disableFirstAdminPage } from './isolation/first-admin';
import { labelLogs } from './isolation/logs';
import { isolateMemory } from './isolation/memory';
import { limitRequests } from './isolation/outgoing';
import { isolatePlugins } from './isolation/plugins';
import { isolateRateLimits } from './isolation/rate-limits';
import { isolateRequests } from './isolation/requests';
import { isolateSecrets } from './isolation/secrets';
import { disableTransfers } from './isolation/transfer';
import { isolateWebhooks } from './isolation/webhooks';
import { registerTenantMcpTools } from './mcp/register-tenant-mcp-tools';
import { getPublicUrl } from './utils/get-public-url';
import { getService } from './utils/get-service';

import type { Plugin } from '@strapi/types';
import type { PluginConfig } from './config';

// Every hour, at a quiet minute
const PURGE_SCHEDULE = '23 * * * *';

const register: Plugin.LoadedPlugin['register'] = async ({ strapi }) => {
  const { internalKey } = strapi.config.get<PluginConfig>('plugin::strapi-tenanted');
  if (internalKey && !getPublicUrl(strapi)) {
    // Otherwise a tenant that is created from inside the network would get a link to "strapi:1337"
    throw new Error(
      'strapi-tenanted needs "url" in config/server together with "internalKey", such as "https://root.example.com". Links to tenants use its protocol and port'
    );
  }

  if (!strapi.config.get('admin.secrets.encryptionKey')) {
    // Otherwise a new tenant's database would be created before its password turns out not to be storable
    throw new Error(
      'strapi-tenanted needs "secrets.encryptionKey" in config/admin, because it encrypts the passwords of tenants\' databases. Set it to a random value, such as from "openssl rand -hex 32", and keep a copy somewhere safe'
    );
  }
  refuseSharedCookies(strapi);

  const tenancy = getService(strapi, 'tenancy');
  const overrides = getService(strapi, 'overrides');
  await tenancy.load();

  // Their jobs run in the context that they are created in, which must not be a request's
  getService(strapi, 'provisioner');
  getService(strapi, 'lifecycle');

  labelLogs(strapi, tenancy);
  isolateDatabase(strapi, tenancy);
  isolateRequests(strapi, tenancy);
  // Before the others, because they add to what a tenant has in its own config
  isolateConfig(strapi, tenancy, overrides);
  isolateSecrets(strapi, tenancy, overrides);
  isolateAddresses(strapi, tenancy);
  isolateRateLimits(strapi, tenancy);
  const storage = getService(strapi, 'storage');
  isolatePublicFolder(strapi, storage);
  isolateFavicon(strapi, tenancy, storage);
  disableFirstAdminPage(strapi);
  isolateDiagnostics(strapi);
  limitRequests(strapi, tenancy);
  registerTenantMcpTools({ strapi });

  if (!tenancy.isPinned()) {
    // Before the plugin changes how jobs work, because this one is not for each tenant
    strapi.cron.add({
      'strapi-tenanted:purge': {
        task: () => getService(strapi, 'lifecycle').purgeDue(),
        options: PURGE_SCHEDULE,
      },
    });
  }
  // Also with a single tenant, because the servers for all tenants have the same jobs
  isolateCron(strapi, tenancy);
  isolatePlugins(strapi, tenancy, overrides);

  // Such a process can keep things in memory, like Strapi normally does
  if (tenancy.isPinned()) return;
  refuseCustomOrder(strapi);
  isolateMemory(strapi, tenancy);
  isolateWebhooks(strapi, tenancy);
  disableTransfers(strapi);

  // Strapi and its plugins finish starting when the server begins to listen, which is after tenants
  // became required. Some of that goes on in the background. Don't cover the call to listen() instead:
  // Node.js would then run every request as part of it, and queries without a tenant would reach the
  // control database.
  const { httpServer } = strapi.server;
  const emit = httpServer.emit.bind(httpServer);
  httpServer.emit = (event: string, ...args: unknown[]) =>
    event === 'listening' ? tenancy.runAsStrapi(() => emit(event, ...args)) : emit(event, ...args);
};

export default register;
