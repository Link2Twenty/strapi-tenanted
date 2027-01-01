import type { Plugin } from '@strapi/types';

const IS_CONTROL = 'plugin::strapi-tenanted.is-control';

/** `permission` is what a user needs in the admin panel. API tokens have one for each action */
const routes = [
  { method: 'GET', path: '/tenants', action: 'find', permission: 'read' },
  { method: 'GET', path: '/tenants/:id', action: 'findOne', permission: 'read' },
  { method: 'POST', path: '/tenants', action: 'create', permission: 'create' },
  { method: 'PUT', path: '/tenants/:id', action: 'update', permission: 'update' },
  { method: 'POST', path: '/tenants/:id/retry', action: 'retry', permission: 'create' },
  { method: 'POST', path: '/tenants/:id/pause', action: 'pause', permission: 'pause' },
  { method: 'POST', path: '/tenants/:id/resume', action: 'resume', permission: 'pause' },
  { method: 'DELETE', path: '/tenants/:id', action: 'delete', permission: 'delete' },
  { method: 'POST', path: '/tenants/:id/restore', action: 'restore', permission: 'delete' },
];

const adminRoutes = [
  ...routes,
  // Signing in to a tenant only makes sense in a browser
  { method: 'POST', path: '/tenants/:id/open', action: 'open', permission: 'open' },
  // To choose from in the form for a tenant
  { method: 'GET', path: '/plugins', action: 'findPlugins', permission: 'read' },
  { method: 'GET', path: '/problems', action: 'findProblems', permission: 'read' },
];

const contentApiRoutes = [...routes, { method: 'GET', path: '/health', action: 'health' }];

/** For the admin panel, at /strapi-tenanted. The root user's permissions decide what is allowed */
const admin = () => ({
  type: 'admin',
  routes: [
    ...adminRoutes.map(({ method, path, action, permission }) => ({
      method,
      path,
      handler: `tenants.${action}`,
      config: {
        policies: [
          IS_CONTROL,
          'admin::isAuthenticatedAdmin',
          {
            name: 'admin::hasPermissions',
            config: { actions: [`plugin::strapi-tenanted.tenants.${permission}`] },
          },
        ],
      },
    })),
    // The ticket in the link is what signs the root user in
    { method: 'GET', path: '/enter', handler: 'tenants.enter', config: { auth: false } },
  ],
});

/** For scripts, at /api/strapi-tenanted. The API token's permissions decide what is allowed */
const contentApi = () => ({
  type: 'content-api',
  routes: contentApiRoutes.map(({ method, path, action }) => ({
    method,
    path,
    handler: `tenants.${action}`,
    config: { policies: [IS_CONTROL] },
  })),
});

export default { admin, 'content-api': contentApi } as unknown as Plugin.LoadedPlugin['routes'];
