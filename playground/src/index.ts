import { createServer } from 'node:http';

import { seedControl, seedTenant } from './seed';

// In this app, a tenant's first associated hostname is the one of their website.
//
// Emails for website users link to a page on that website. Strapi keeps its address in a
// setting of the Users & Permissions plugin, so each tenant has one.
const setWebsiteLinks = async (strapi, [hostname]: string[]) => {
  if (!hostname) return;
  const settings = strapi.store({ type: 'plugin', name: 'users-permissions', key: 'advanced' });
  await settings.set({
    value: {
      ...(await settings.get()),
      email_reset_password: `https://${hostname}/reset-password`,
    },
  });
};

let ownServer: ReturnType<typeof createServer> | undefined;

export default {
  // For the tests. Some plugins open a port of their own, always the same one
  register() {
    if (!process.env.OWN_PORT) return;
    ownServer = createServer((_req, res) => res.end('open'));
    ownServer.listen(Number(process.env.OWN_PORT), '127.0.0.1');
  },

  destroy() {
    ownServer?.close();
  },

  // Runs for the control database when Strapi starts, and for a tenant each time it is migrated or its
  // hostnames change
  async bootstrap({ strapi }) {
    const tenant = strapi.service('plugin::strapi-tenanted.tenancy').current();
    if (tenant) await setWebsiteLinks(strapi, tenant.associatedHostnames);

    if (process.env.NODE_ENV !== 'development') return;
    if (tenant) await seedTenant(strapi, tenant.id);
    else await seedControl(strapi);
  },
};
