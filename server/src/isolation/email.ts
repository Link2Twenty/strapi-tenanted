import { loadProvider } from '../utils/load-provider';

import type { Core } from '@strapi/strapi';
import type { Overrides } from '../services/overrides';
import type { Tenancy } from '../services/tenancy';

type Provider = Record<string | symbol, unknown>;
type ProviderModule = { init(options: unknown, settings: unknown): Provider };
type EmailConfig = { provider: string; providerOptions?: unknown; settings?: unknown };

/** Lets a tenant with their own email settings use them. The others keep the shared provider */
export const isolateEmail = (strapi: Core.Strapi, tenancy: Tenancy, overrides: Overrides) => {
  const plugin = strapi.plugin('email') as unknown as { provider: Provider } | undefined;
  if (!plugin) return;

  const shared = plugin.provider;
  // By uid, because a new tenant can get the id of one that was removed
  const providers = new Map<string, { config: string; provider: Provider }>();

  const getProvider = (): Provider => {
    tenancy.assertOpen();
    const tenant = tenancy.current();
    if (!tenant?.config || !overrides.get(tenant, 'plugin::email')) return shared;

    let own = providers.get(tenant.uid);
    if (own?.config !== tenant.config) {
      const settings = strapi.config.get<EmailConfig>('plugin::email');
      const name = settings.provider.toLowerCase();
      const provider = loadProvider<ProviderModule>(strapi, 'email', name).init(
        settings.providerOptions,
        settings.settings
      );
      own = { config: tenant.config, provider };
      providers.set(tenant.uid, own);
    }
    return own!.provider;
  };

  plugin.provider = new Proxy(shared, {
    get(_target, key) {
      const provider = getProvider();
      const value = Reflect.get(provider, key, provider);
      return typeof value === 'function' ? value.bind(provider) : value;
    },
    has: (_target, key) => Reflect.has(getProvider(), key),
  });
};
