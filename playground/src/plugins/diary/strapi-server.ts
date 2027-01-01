// Only for the tests, which turn it on with DIARY. It adds something to Strapi in every way that a plugin
// can, and remembers what each of those heard about which tenant.

const COURSE = 'api::course.course';
const PERMISSION = 'plugin::diary.read';

const heard: { by: string; tenant?: string }[] = [];
const note = (by: string) =>
  heard.push({ by, tenant: strapi.service('plugin::strapi-tenanted.tenancy').current()?.id });

const isCourse = ({ uid }) => uid === COURSE;

/** What to do without waiting for it, for the tests about that. It goes wrong if the tenant can't be used */
const late = { isOn: false, errors: [] as string[] };
const writeLater = (by: string) => {
  if (!late.isOn) return;
  setTimeout(() => {
    strapi.db
      .query('plugin::diary.page')
      .create({ data: { text: by } })
      .catch((error: Error) => late.errors.push(error.message));
  }, 50);
};

/** Written as a class, like some plugins do */
class Subscriber {
  models = [COURSE];

  afterCreate() {
    note('lifecycle of a class');
    writeLater('lifecycle of a class');
  }
}

const onCreate = async (info) => {
  if (!isCourse(info)) return;
  note('event');
  writeLater('event');
};
const onCreateUntilRemoved = async () => note('removed event');

export default {
  register({ strapi }) {
    strapi.documents.use((ctx, next) => {
      if (isCourse(ctx) && ctx.action === 'create') {
        note('document service');
        writeLater('document service');
      }
      return next();
    });
    strapi.server.use(async (ctx, next) => {
      await next();
      ctx.set('X-Diary', 'on');
      if (ctx.path === '/api/diary/pages') writeLater('middleware');
    });
    strapi.server.routes({
      type: 'content-api',
      prefix: '/diary-typed',
      routes: [{ method: 'GET', path: '/', handler: answer, config: { auth: false } }],
    });
    // Lets someone in to the content API
    strapi.get('auth').register('content-api', {
      name: 'diary',
      authenticate: (ctx) => ({ authenticated: ctx.get('X-Diary-Key') === 'open' }),
      verify() {},
    });
  },

  async bootstrap({ strapi }) {
    strapi.db.lifecycles.subscribe(new Subscriber());
    strapi.db.lifecycles.subscribe((event) => {
      if (event.action === 'afterCreate' && event.model.uid === COURSE) note('lifecycle');
    });
    strapi.eventHub.on('entry.create', onCreate);
    strapi.eventHub.once('entry.create', () => note('first event'));
    strapi.eventHub.on('entry.create', onCreateUntilRemoved);
    strapi.eventHub.off('entry.create', onCreateUntilRemoved);
    strapi.eventHub.subscribe(async (event, info) => {
      if (event === 'entry.create' && isCourse(info)) note('every event');
    });
    strapi.cron.add({
      diary: { task: async () => note('scheduled job'), options: '0 0 1 1 *' },
    });
    strapi.server.routes([
      { method: 'GET', path: '/diary-late', handler: answer, config: { auth: false } },
    ]);
    strapi.server.router.get('/diary-direct', answer);

    await strapi
      .service('admin::permission')
      .actionProvider.registerMany([
        { section: 'plugins', displayName: 'Read', uid: 'read', pluginName: 'diary' },
      ]);
  },

  contentTypes: {
    page: {
      schema: {
        kind: 'collectionType',
        collectionName: 'diary_pages',
        info: { singularName: 'page', pluralName: 'pages', displayName: 'Diary page' },
        options: { draftAndPublish: false },
        attributes: { text: { type: 'string' } },
      },
    },
  },

  services: {
    log: () => ({ heard, late, writeLater }),
  },

  controllers: {
    pages: {
      find(ctx) {
        writeLater('route');
        answer(ctx);
      },
      // Plans something for later, for one tenant
      plan(ctx) {
        strapi.cron.add({
          'diary-planned': { task: async () => note('planned job'), options: '0 0 1 1 *' },
        });
        ctx.body = { ok: true };
      },
    },
  },

  // Strapi puts the name of the plugin in front of these
  routes: {
    'content-api': {
      type: 'content-api',
      routes: [
        { method: 'GET', path: '/pages', handler: 'pages.find', config: { auth: false } },
        { method: 'POST', path: '/plan', handler: 'pages.plan', config: { auth: false } },
      ],
    },
    admin: {
      type: 'admin',
      routes: [
        {
          method: 'GET',
          path: '/pages',
          handler: 'pages.find',
          config: {
            policies: [{ name: 'admin::hasPermissions', config: { actions: [PERMISSION] } }],
          },
        },
      ],
    },
  },
};

function answer(ctx) {
  ctx.body = { ok: true };
}
