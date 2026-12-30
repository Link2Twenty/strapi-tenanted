import { ManyWays } from '@strapi/icons';

import { Initializer } from './components/Initializer';
import { PERMISSIONS } from './permissions';
import { PLUGIN_ID } from './pluginId';
import { getTranslation } from './utils/getTranslation';

// Types
import type { StrapiApp } from '@strapi/strapi/admin';

const plugin: StrapiApp['appPlugins'][string] = {
  register(app) {
    app.registerPlugin({
      id: PLUGIN_ID,
      initializer: Initializer,
      isReady: false,
      name: PLUGIN_ID,
    });

    // Tenants' own users never have this permission, so they don't see the link
    app.addMenuLink({
      to: `plugins/${PLUGIN_ID}`,
      icon: ManyWays,
      intlLabel: { id: getTranslation('plugin.name'), defaultMessage: 'Tenants' },
      Component: () => import('./pages/TenantsPage'),
      permissions: PERMISSIONS.read,
    });
  },

  registerTrads({ locales }) {
    return Promise.all(
      locales.map(async (locale) => {
        try {
          const { default: data } = (await import(`./translations/${locale}.json`)) as {
            default: Record<string, string>;
          };
          const entries = Object.entries(data).map(([key, value]) => [getTranslation(key), value]);
          return { data: Object.fromEntries(entries), locale };
        } catch {
          return { data: {}, locale };
        }
      })
    );
  },
};

export default plugin;
