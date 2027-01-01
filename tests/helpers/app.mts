import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

import { root } from '../../scripts/lib/playground.mts';
import { plugin } from './plugin.mts';

import type { Core } from '@strapi/strapi';
import type { Middleware } from 'koa';
import type { PluginConfig } from '../../server/src/config/index.ts';
import type { Services } from '../../server/src/services/index.ts';
import type { ProviderOptions } from '../../server/src/services/storage.ts';
import type { NewAdmin } from '../../server/src/utils/validation.ts';

type Method = (...args: any[]) => any;
type Factories = Record<string, unknown>;
type Tasks = Record<string, Task>;
type Origin = { jwtSecret: string; algorithm?: string };
export type Task = { task: Method; options?: unknown; tenantsAtOnce?: number };
export type LogEntry = { level?: string; message: string; tenant?: string };
/** Strapi's real registry for services or controllers */
type Registry = {
  get(uid: string): any;
  set(uid: string, value: unknown): Registry;
  add(namespace: string, values: Factories): Registry;
  extend(uid: string, change: (current: any) => any): Registry;
};
export type AppOptions = Partial<
  Pick<
    PluginConfig,
    | 'internalKey'
    | 'separateMemory'
    | 'backgroundWork'
    | 'pathsWithoutTenant'
    | 'allowedPrivateHosts'
  >
> & {
  tenants?: string[];
  /** Limits the app to one tenant, or to "control" */
  pinned?: string;
  load?: boolean;
  upload?: { provider?: string; providerOptions?: ProviderOptions; actionOptions?: object };
  uploads?: Partial<PluginConfig['uploads']>;
  futureFlags?: string[];
  serverUrl?: string;
  /** More of what is in the config folder */
  config?: Record<string, unknown>;
  /** Services and controllers of other plugins, by namespace. They start in this order */
  modules?: Record<string, { services?: Factories; controllers?: Factories }>;
  plugins?: string[];
  log?: Record<string, Method>;
};
/** What a test looks at after a request */
export type FakeContext = {
  [key: string]: any;
  sent?: Record<string, string>;
};

// The database package is Strapi's own dependency, not this plugin's
const requireFromStrapi = createRequire(
  createRequire(path.join(root, 'package.json')).resolve('@strapi/strapi/package.json')
);
const { Database } = requireFromStrapi('@strapi/database');
// Strapi doesn't export these. They are the real ones, because the plugin depends on how they work
const requireRegistry = (name: string): ((strapi: unknown) => Registry) => {
  const core = path.dirname(requireFromStrapi.resolve('@strapi/core/package.json'));
  return requireFromStrapi(path.join(core, 'dist/registries', name));
};

const quiet = { debug() {}, info() {}, warn() {}, error() {} };

// Like Strapi's logger, where each method ends up in `write`. Keeps what would have been written
const createLog = (lines: LogEntry[]) => {
  const log: Record<string, Method> = { write: (entry: LogEntry) => lines.push(entry) };
  for (const level of Object.keys(quiet)) {
    log[level] = (message: string | Error) =>
      log.write(message instanceof Error ? Object.assign(message, { level }) : { level, message });
  }
  return log;
};
const PLUGIN = 'plugin::strapi-tenanted.';

const pluginModels = () =>
  Object.entries(plugin.contentTypes).map(([name, { schema }]) => ({
    uid: `${PLUGIN}${name}`,
    singularName: schema.info.singularName,
    tableName: schema.collectionName,
    attributes: {
      id: { type: 'increments' },
      documentId: { type: 'string', default: () => crypto.randomUUID() },
      ...structuredClone(schema.attributes),
      createdAt: { type: 'datetime' },
      updatedAt: { type: 'datetime' },
    },
    indexes: structuredClone(schema.indexes),
  }));

const models = () => [
  {
    uid: 'api::topic.topic',
    singularName: 'topic',
    tableName: 'topics',
    attributes: { id: { type: 'increments' }, name: { type: 'string' } },
  },
  {
    uid: 'api::course.course',
    singularName: 'course',
    tableName: 'courses',
    attributes: {
      id: { type: 'increments' },
      title: { type: 'string' },
      topics: { type: 'relation', relation: 'manyToMany', target: 'api::topic.topic' },
    },
  },
  {
    uid: 'admin::user',
    singularName: 'user',
    tableName: 'admin_users',
    attributes: {
      id: { type: 'increments' },
      email: { type: 'string' },
      isActive: { type: 'boolean' },
      blocked: { type: 'boolean' },
    },
  },
  {
    uid: 'admin::session',
    singularName: 'session',
    tableName: 'strapi_sessions',
    attributes: {
      id: { type: 'increments' },
      sessionId: { type: 'string' },
      deviceId: { type: 'string' },
      metadata: { type: 'json' },
      absoluteExpiresAt: { type: 'datetime' },
    },
  },
  ...pluginModels(),
];

// Not real encryption, but enough to tell whether something was stored as it is
const encryption = {
  encrypt: (value: string) => `encrypted:${Buffer.from(value).toString('base64')}`,
  decrypt: (value: string) => Buffer.from(value.replace('encrypted:', ''), 'base64').toString(),
};

export const hostOf = (id: string) => `${id}.example.test`;

// Builds just enough of a Strapi app to register the plugin. The databases are real, but in SQLite.
export const createApp = async ({
  tenants = ['acme', 'globex'],
  pinned,
  load = true,
  upload = {},
  uploads = {},
  internalKey,
  futureFlags = [],
  serverUrl = 'https://root.example.test',
  separateMemory = [],
  backgroundWork = {},
  pathsWithoutTenant = [],
  allowedPrivateHosts = [],
  config = {},
  modules = {},
  plugins = ['strapi-tenanted', ...Object.keys(modules).map((name) => name.split('::')[1])],
  log,
}: AppOptions = {}) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'strapi-tenanted-'));
  const connectionOf = (name: string) => ({ filename: path.join(dir, `${name}.db`) });

  fs.mkdirSync(path.join(dir, 'public/uploads'), { recursive: true });
  const providersDir = path.join(dir, 'node_modules/@strapi');
  fs.mkdirSync(path.join(providersDir, 'provider-upload-fake'), { recursive: true });
  fs.symlinkSync(
    path.dirname(requireFromStrapi.resolve('@strapi/provider-upload-local/package.json')),
    path.join(providersDir, 'provider-upload-local')
  );
  // Remembers what it was asked to do, in a class, because some providers are written that way
  fs.writeFileSync(
    path.join(providersDir, 'provider-upload-fake/index.js'),
    `class FakeProvider {
      constructor(options) { this.options = options; this.calls = []; }
      uploadStream(file, options) { this.calls.push(['uploadStream', file, options]); }
      replaceStream(...args) { this.calls.push(['replaceStream', ...args]); }
      delete(file, options) { this.calls.push(['delete', file, options]); return this; }
    }
    module.exports = { init: (options) => new FakeProvider(options) };`
  );
  fs.mkdirSync(path.join(providersDir, 'provider-email-fake'));
  fs.writeFileSync(
    path.join(providersDir, 'provider-email-fake/index.js'),
    `module.exports = {
      init: (options, settings) => ({ send: (email) => ({ options, settings, email }) }),
    };`
  );

  const createDatabase = async (name: string) => {
    const db: Core.Strapi['db'] = new Database({
      connection: { client: 'sqlite', connection: connectionOf(name), useNullAsDefault: true },
      settings: { migrations: { dir: path.join(dir, 'migrations') } },
      logger: quiet,
    });
    await db.init({ models: models() as Parameters<typeof db.init>[0]['models'] });
    return db;
  };

  const settings: Record<string, any> = {
    'plugin::strapi-tenanted': {
      controlHostnames: ['root.example.test'],
      internalKey,
      provisioning: { databasePrefix: 'tenant-', maxMinutes: 10 },
      uploads: { directory: 'tenants', ...uploads },
      pool: { min: 0, max: 5 },
      maxConnections: 100,
      separateMemory,
      backgroundWork,
      pathsWithoutTenant,
      allowedPrivateHosts,
      rootSessionHours: 4,
      keepDeletedForDays: 30,
    },
    'server.url': serverUrl,
    'server.absoluteUrl': serverUrl,
    'admin.url': `${serverUrl}/admin`,
    'admin.absoluteUrl': `${serverUrl}/admin`,
    admin: { url: `${serverUrl}/admin`, other: 1 },
    'plugin::upload': upload,
    // Upload providers are looked up from here
    'enabledPlugins.upload': { pathToPlugin: dir },
    'enabledPlugins.email': { pathToPlugin: dir },
    'plugin::email': { provider: 'shared', settings: { from: 'app@example.test' } },
    custom: { color: 'blue', links: { help: '/help', terms: '/terms' } },
    'plugin::users-permissions': {},
    dirs: { app: { root: dir }, static: { public: path.join(dir, 'public') } },
    'plugin::users-permissions.jwtSecret': 'users-secret',
    'admin.auth.secret': 'admin-secret',
    'admin.secrets.encryptionKey': 'shared-key',
    ...config,
  };
  const origins: Record<string, Origin> = {};
  // One can also be only a function
  const jobs: Record<string, any> = {};
  const sent: { url: string; info: unknown }[] = [];
  const subscribers: Method[] = [];
  const middleware: Middleware[] = [];
  const webhooks: Record<string, { url: string; [key: string]: unknown }[]> = {};
  const actions: { uid: string; [key: string]: unknown }[] = [];
  const invited: ({ tenant?: string } & Partial<NewAdmin> & Record<string, unknown>)[] = [];
  const mcpTools: { name: string; [key: string]: any }[] = [];
  const services = {} as Services;
  const logged: LogEntry[] = [];
  const permissions: Record<string, { action: string }[]> = {};
  let worker: Method;

  const fake = {
    isLoaded: false,
    log: log ?? createLog(logged),
    db: await createDatabase('control'),
    config: {
      get: (key: string | string[], fallback?: unknown) =>
        settings[
          [key]
            .flat()
            .join('.')
            .replace(/^plugin\./, 'plugin::')
        ] ?? fallback,
      has: (key: string) => key in settings,
    },
    admin: {
      routes: {
        admin: {
          routes: [
            { handler: 'authentication.registerAdmin' },
            { handler: 'admin.debugDump' },
            { handler: 'authenticated-user.getOwnPermissions' },
          ],
        },
      },
    },
    startupLogger: { logStats() {}, logFirstStartupMessage() {} },
    features: { future: { isEnabled: (flag: string) => futureFlags.includes(flag) } },
    get dirs(): Core.Strapi['dirs'] {
      return this.config.get('dirs');
    },
    server: {
      app: {
        middleware,
        keys: ['key-a', 'key-b'],
        use: (handler: Middleware) => middleware.push(handler),
      },
      routes() {},
      router: { register() {} },
      httpServer: Object.assign(new EventEmitter(), { listening: load }),
      use: (handler: Middleware) => middleware.push(handler),
    },
    ai: { mcp: { registerTool: (tool: { name: string }) => mcpTools.push(tool) } },
    // Strapi's own has more, and only looks at whether the session is there. Here, a token is its id
    sessionManager: Object.assign(
      () => {
        const exists = async (sessionId: string) =>
          (await strapi.db.query('admin::session').count({ where: { sessionId } })) > 0;
        return {
          isSessionActive: exists,
          validateRefreshToken: async (sessionId: string) => ({
            isValid: await exists(sessionId),
            sessionId,
          }),
          generateAccessToken: async (sessionId: string) => ({ token: `access to ${sessionId}` }),
        };
      },
      {
        defineOrigin: (name: string, options: Origin) => (origins[name] = options),
      }
    ),
    cron: {
      add: (tasks: Tasks) => Object.assign(jobs, tasks),
      remove: (name: string) => delete jobs[name],
    },
    documents: { use() {} },
    requestContext: { get: () => undefined },
    eventHub: {
      on() {},
      off() {},
      unsubscribe() {},
      subscribe: (subscriber: Method) => subscribers.push(subscriber),
      async emit(event: string, info: unknown) {
        for (const subscriber of subscribers) await subscriber(event, info);
      },
    },
    plugin: (name: string) =>
      ({ upload: uploadPlugin, email: emailPlugin })[name as 'upload' | 'email'],
    plugins: Object.fromEntries(plugins.map((name) => [name, {}])),
    get: (name: string) =>
      ({
        ...registries,
        webhookRunner: runner,
        webhookStore: store,
        middlewares: { extend() {} },
        modules: { getAll: () => ({}) },
        auth: { authenticate() {}, register() {} },
      })[name as 'services'],
    service(uid: string) {
      if (uid.startsWith(PLUGIN)) {
        const name = uid.slice(PLUGIN.length) as keyof Services;
        const create = plugin.services[name] as Method;
        services[name] ??= create({ strapi });
        return services[name];
      }
      const ofStrapi: Record<string, object> = {
        'admin::encryption': encryption,
        'admin::auth': adminAuth,
        'admin::permission': {
          actionProvider: { registerMany: (list: typeof actions) => actions.push(...list) },
          engine: { hooks: { 'before-format::validate.permission': { register() {} } } },
          findUserPermissions: async ({ id }: { id: string }) => permissions[id] ?? [],
        },
        'admin::role': { getSuperAdmin: async () => ({ id: 1 }) },
        'plugin::upload.file': files,
        'admin::metrics': { sendDidInviteUser: async () => {} },
        'admin::user': {
          getLanguagesInUse: async () => [],
          exists: async () => false,
          create: async (user: object) =>
            invited.push({ tenant: services.tenancy.current()?.id, ...user }),
        },
      };
      return ofStrapi[uid] ?? registries.services.get(uid);
    },
  };
  const strapi = fake as unknown as Core.Strapi;
  const registries = {
    services: requireRegistry('services')(strapi),
    controllers: requireRegistry('controllers')(strapi),
  };
  for (const [namespace, module] of Object.entries(modules)) {
    registries.services.add(namespace, module.services ?? {});
    registries.controllers.add(namespace, module.controllers ?? {});
  }
  const files = { fetchUrlToInputFile: async () => {} };
  const adminAuth = {
    hashPassword: async (password: string) => `hash of ${password.length}`,
    forgotPassword: async (work?: Method) => work?.(),
  };
  // Strapi's code uses the global in places
  globalThis.strapi = strapi;

  // Strapi puts the provider's methods on top of an object with defaults
  const sharedCalls: unknown[] = [];
  const uploadPlugin = {
    provider: Object.assign(Object.create({ isPrivate: () => false }), {
      uploadStream: async (file: unknown) => sharedCalls.push(file),
    }),
  };
  const emailPlugin = { provider: { send: () => 'shared provider' } };
  const store = {
    allowedEvents: new Map([['ENTRY_PUBLISH', 'entry.publish']]),
    findWebhooks: async () => {
      if (strapi.db.inTransaction()) throw new Error('Used the open transaction');
      return webhooks[services.tenancy.current()?.id ?? 'control'] ?? [];
    },
  };
  const runner: Record<string, any> = {
    config: { defaultHeaders: { authorization: 'shared' } },
    async run() {
      return this.config.defaultHeaders;
    },
    webhooksMap: new Map(),
    listeners: new Map(),
    queue: {
      subscribe: (callback: Method) => (worker = callback),
      enqueue: (job: object) => worker(job),
    },
    add: (webhook: object) => runner.webhooksMap.set('entry.publish', [webhook]),
    // Strapi takes the release from the context that the entry is published in
    createListener(event: string) {
      this.listeners.set(event, async (info: { releaseId?: unknown }) =>
        this.queue.enqueue({ event, info, releaseId: info.releaseId })
      );
    },
    async executeListener({ event, info, releaseId }: Record<string, any>) {
      if (releaseId !== undefined) return;
      for (const { url } of this.webhooksMap.get(event) ?? []) sent.push({ url, info });
    },
  };

  const control = strapi.db;
  await control.schema.sync();

  // Adds a tenant the way another server would, without this one knowing
  const addTenant = async (
    id: string,
    {
      state = 'ready',
      connection = connectionOf(id),
      associated = [],
    }: { state?: string; connection?: object | null; associated?: string[] } = {}
  ) => {
    const raw = (callback: () => Promise<void>) =>
      services.tenancy ? services.tenancy.runInControlDatabase(callback) : callback();
    await raw(async () => {
      await control.query(`${PLUGIN}tenant`).create({
        data: {
          tenantId: id,
          state,
          connection: connection && encryption.encrypt(JSON.stringify(connection)),
        },
      });
      for (const name of [hostOf(id), ...associated]) {
        await control.query(`${PLUGIN}hostname`).create({ data: { name, tenantId: id } });
      }
    });
  };
  for (const id of tenants) await addTenant(id);

  if (pinned) process.env.STRAPI_TENANT = pinned;
  try {
    await plugin.register({ strapi });
  } catch (error) {
    await control.destroy();
    fs.rmSync(dir, { recursive: true, force: true });
    throw error;
  } finally {
    delete process.env.STRAPI_TENANT;
  }
  const { registry, tenancy, provisioner, lifecycle, storage, root: rootService } = services;

  // Creates the tables, like starting Strapi for the tenant does
  const migrate = async (id: string) => {
    const db = await createDatabase(id);
    await db.schema.sync();
    await db.destroy();
  };
  provisioner.migrate = migrate;
  rootService.ensureSystemUser = async () => ({ id: 1 });

  fake.sessionManager.defineOrigin('admin', { jwtSecret: 'admin-secret', algorithm: 'HS256' });
  try {
    await plugin.bootstrap({ strapi });
  } catch (error) {
    await strapi.db.destroy();
    fs.rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  if (load) fake.isLoaded = true;

  // Returns the status. Pass `headers` to add some, and `ctx` to look at the rest afterwards
  const request = async (
    hostname: string,
    requestPath = '/api/courses',
    next: Method = async () => {},
    {
      headers = {},
      ctx = {},
    }: { headers?: Record<string, string | undefined>; ctx?: FakeContext } = {}
  ): Promise<number> => {
    const answer = (status: number) => (message: string) => Object.assign(ctx, { status, message });
    // Tests that care about when the answer was sent bring their own
    ctx.res ??= Object.assign(new EventEmitter(), { closed: true });
    Object.assign(ctx, {
      hostname,
      path: requestPath,
      status: 200,
      req: { headers },
      sent: {},
      get: (name: string) => headers[name] ?? '',
      set: (name: string, value: string) => (ctx.sent![name] = value),
      vary: (names: string[]) => (ctx.sent!.Vary = names.join(', ')),
      badRequest: answer(400),
      forbidden: answer(403),
      notFound: answer(404),
      serviceUnavailable: answer(503),
    });
    await middleware[0](ctx as Parameters<Middleware>[0], next);
    return ctx.status;
  };

  return {
    strapi,
    settings,
    registry,
    tenancy,
    provisioner,
    lifecycle,
    storage,
    rootService,
    addTenant,
    connectionOf,
    migrate,
    request,
    origins,
    jobs,
    sent,
    webhooks,
    runner,
    dir,
    sharedCalls,
    logged,
    permissions,
    adminAuth,
    getProvider: () => uploadPlugin.provider as Record<string, any>,
    actions,
    invited,
    mcpTools,
    courses: () => strapi.db.query('api::course.course'),
    topics: () => strapi.db.query('api::topic.topic'),
    rows: (name: string): Promise<Record<string, any>[]> =>
      tenancy.runInControlDatabase(() => control.query(`${PLUGIN}${name}`).findMany()),
    emit: (event: string, info: unknown) => strapi.eventHub.emit(event, info),
    async stop() {
      await plugin.destroy({ strapi });
      await strapi.db.destroy();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
};

export type App = Awaited<ReturnType<typeof createApp>>;
