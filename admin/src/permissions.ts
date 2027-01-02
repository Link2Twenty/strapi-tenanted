/** The plugin's permissions, in the shape that Strapi's permission checks expect */
export const PERMISSIONS = {
  read: [{ action: 'plugin::strapi-tenanted.tenants.read', subject: null }],
  create: [{ action: 'plugin::strapi-tenanted.tenants.create', subject: null }],
  update: [{ action: 'plugin::strapi-tenanted.tenants.update', subject: null }],
  open: [{ action: 'plugin::strapi-tenanted.tenants.open', subject: null }],
  pause: [{ action: 'plugin::strapi-tenanted.tenants.pause', subject: null }],
  delete: [{ action: 'plugin::strapi-tenanted.tenants.delete', subject: null }],
};

/** All of them, as a list. Not made in a component, because Strapi checks them again when the list is new */
export const ALL_PERMISSIONS = Object.values(PERMISSIONS).flat();
