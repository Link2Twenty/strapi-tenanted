import { password, rootEmail, tenants } from './seed.json';

const COURSE = 'api::course.course';
const TOPIC = 'api::topic.topic';

const createSuperAdmin = async (strapi, firstname: string, email: string) => {
  const superAdmin = await strapi.service('admin::role').getSuperAdmin();
  await strapi.service('admin::user').create({
    firstname,
    lastname: 'Admin',
    email,
    password,
    isActive: true,
    roles: [superAdmin.id],
  });
};

const hasAdmin = async (strapi) => (await strapi.db.query('admin::user').count()) > 0;

// The credentials below are public, so index.ts only calls these functions in development.

// Creates the root user and two tenants. The tenants are set up in the background, the same way as
// when the API creates them, and are ready a few seconds after Strapi has started.
export const seedControl = async (strapi) => {
  if (await hasAdmin(strapi)) return;

  await createSuperAdmin(strapi, 'Root', rootEmail);
  for (const id of Object.keys(tenants)) {
    await strapi
      .service('plugin::strapi-tenanted.provisioner')
      .create({ id, hostname: `${id}.localhost`, associatedHostnames: [`app.${id}.localhost`] });
  }
};

// Fills a tenant's empty database with an admin user and some courses
export const seedTenant = async (strapi, tenantId: string) => {
  const content = tenants[tenantId];
  if (!content || (await hasAdmin(strapi))) return;

  await createSuperAdmin(strapi, tenantId, `admin@${tenantId}.example.com`);

  const topics = new Map<string, string>();
  for (const name of new Set(Object.values<string[]>(content.courses).flat())) {
    const { documentId } = await strapi.documents(TOPIC).create({ data: { name } });
    topics.set(name, documentId);
  }
  for (const [title, names] of Object.entries<string[]>(content.courses)) {
    await strapi.documents(COURSE).create({
      data: { title, topics: names.map((name) => topics.get(name)) },
      status: 'published',
    });
  }

  const publicRole = await strapi.db
    .query('plugin::users-permissions.role')
    .findOne({ where: { type: 'public' } });
  for (const uid of [COURSE, TOPIC]) {
    for (const action of ['find', 'findOne']) {
      await strapi.db
        .query('plugin::users-permissions.permission')
        .create({ data: { action: `${uid}.${action}`, role: publicRole.id } });
    }
  }
};
