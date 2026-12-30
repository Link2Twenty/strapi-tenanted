export default [
  'strapi::logger',
  'strapi::errors',
  'strapi::security',
  {
    name: 'strapi::cors',
    config: {
      // In the browser, only the tenant's associated hostnames can use Strapi from another address
      origin() {
        const tenant = strapi.service('plugin::strapi-tenanted.tenancy').current();
        return (tenant?.associatedHostnames ?? []).map((hostname) => `https://${hostname}`);
      },
    },
  },
  'strapi::poweredBy',
  'strapi::query',
  'strapi::body',
  'strapi::session',
  'strapi::favicon',
  'strapi::public',
];
