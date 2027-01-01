import { AsyncLocalStorage } from 'node:async_hooks';

import { ALWAYS_ON } from '../utils/always-on';
import { overrideConfig } from '../utils/override-config';
import { isRecord } from '../utils/validation';
import { describeProperties } from './memory';

import type { Core } from '@strapi/strapi';
import type { Context, Middleware, Next } from 'koa';
import type { PluginConfig } from '../config';
import type { Overrides } from '../services/overrides';
import type { Tenancy } from '../services/tenancy';

type Callback = (...args: never[]) => unknown;
type Module = Record<'register' | 'bootstrap', () => Promise<void>>;
/** Runs something that isn't the plugin's own work any more, such as the rest of a request */
type Leave = <T>(callback: () => T) => T;
/** Does something else for the tenants that have a plugin off. By default, the one that is starting */
type Guard = <T extends Callback>(callback: T, otherwise: Callback, name?: string) => T;
type Tools = {
  /** The plugin that is starting */
  starting: AsyncLocalStorage<string>;
  isOff(name: string | undefined): boolean;
  /** Runs a part of a plugin. If it is in `backgroundWork`, that can go on after the request */
  perform: <T>(name: string | undefined, part: (leave?: Leave) => T) => T;
  guard: Guard;
};
type Permission = { action: string; subject?: string | null };
type Strategy = { authenticate: Callback };
type Route = { info?: { pluginName?: string; [OWNER]?: string } };
type AdminRoute = { handler: unknown; config?: { middlewares?: unknown[] } };
type Tasks = Record<string, Callback | { task: Callback }>;
/** The parts of Strapi where a plugin adds something of its own. Its types don't have all of these */
type Extendable = {
  services: { get(uid: string): object | undefined };
  modules: { getAll(prefix: string): Record<string, Module> };
  auth: {
    authenticate(ctx: Context, next: Next): unknown;
    register(type: string, strategy: Strategy): unknown;
  };
  server: { routes(routes: Route[] | { routes?: Route[] }): unknown };
  router: {
    register(path: unknown, methods: string[], middleware: unknown, opts: unknown): unknown;
  };
  documents: { use(middleware: Callback): unknown };
  lifecycles: { subscribe(subscriber: Callback | object): unknown };
  hooks: Record<
    string,
    { register(handler: (context: { permission: Permission }) => unknown): void }
  >;
};

/** Who added a route, if that isn't in `pluginName`. Strapi also uses that to look up a controller */
const OWNER = Symbol('plugin');
const PLUGIN_UID_RE = /^plugin::([^.]+)\./;

const ownerOf = (route: Route | undefined) => route?.info?.[OWNER] ?? route?.info?.pluginName;
const skip = () => undefined;
const goOn = (_ctx: unknown, next: Next) => next();
const answerNotFound = (ctx: Context) => ctx.notFound();

/**
 * Turns plugins off for the tenants that have `plugins.<name>.enabled` set to false in their config.
 *
 * A plugin starts once, for everyone. So it can't be left out, but what it adds to Strapi can be skipped
 * for a tenant. Its data and permissions stay in the tenant's database, for when it is turned on again.
 * What the app itself asks of a plugin, such as one of its services or policies, goes on working: an app
 * can count on a policy to keep people out.
 */
export const isolatePlugins = (strapi: Core.Strapi, tenancy: Tenancy, overrides: Overrides) => {
  const isOff = (name: string | undefined): boolean => {
    const tenant = tenancy.current();
    if (!tenant || name === undefined) return false;
    return overrides.get(tenant, `plugins.${name}.enabled`) === false;
  };

  // Remembers which plugin is starting, so that what it adds can be skipped later. Strapi goes through
  // the plugins one by one, and this runs while it does, so it still looks at the ones after this.
  const starting = new AsyncLocalStorage<string>();
  const modules = strapi.get('modules') as unknown as Extendable['modules'];
  for (const [namespace, module] of Object.entries(modules.getAll('plugin::'))) {
    const name = namespace.replace('plugin::', '');
    if (ALWAYS_ON.includes(name)) continue;
    for (const step of ['register', 'bootstrap'] as const) {
      const run = module[step].bind(module);
      module[step] = () => starting.run(name, run);
    }
  }

  const { backgroundWork } = strapi.config.get<PluginConfig>('plugin::strapi-tenanted');
  const perform: Tools['perform'] = (name, part) =>
    name !== undefined && backgroundWork[`plugin::${name}`] === true
      ? tenancy.keepOpen(part)
      : part();

  const guard: Guard = (callback, otherwise, name = starting.getStore()) => {
    if (name === undefined) return callback;
    return function (this: unknown, ...args: unknown[]) {
      if (isOff(name)) return Reflect.apply(otherwise, this, args);
      return perform(name, (leave) =>
        Reflect.apply(
          callback,
          this,
          // Such as the `next` of a middleware
          leave
            ? args.map((arg) =>
                typeof arg === 'function' ? (...rest: unknown[]) => leave(() => arg(...rest)) : arg
              )
            : args
        )
      );
    } as unknown as typeof callback;
  };

  const tools = { starting, isOff, perform, guard };
  followServices(strapi, tools);
  guardRoutes(strapi, tools);
  guardListeners(strapi, tools);
  guardPermissions(strapi, tools);

  // For the list of plugins in the admin panel
  overrideConfig(strapi, (name, value) =>
    name === 'enabledPlugins' && isRecord(value) && tenancy.current()
      ? Object.fromEntries(Object.entries(value).filter(([plugin]) => !isOff(plugin)))
      : value
  );
};

/** Lets the services of a plugin go on after the request, whoever calls them */
const followServices = (strapi: Core.Strapi, { perform }: Tools) => {
  const services = strapi.get('services') as unknown as Extendable['services'];
  const { backgroundWork } = strapi.config.get<PluginConfig>('plugin::strapi-tenanted');
  const isListed = (uid: string) => backgroundWork[uid.split('.')[0]] === true;
  const get = services.get.bind(services);
  // What everyone gets instead. Most are the same object, with other methods
  const followed = new WeakMap<object, object>();

  const follow = (method: Callback, name: string) =>
    new Proxy(method, {
      apply: (target, self, args) => perform(name, () => Reflect.apply(target, self, args)),
    });

  services.get = (uid) => {
    const service = get(uid);
    if (!service || !isListed(uid)) return service;
    const known = followed.get(service);
    if (known) return known;

    const [, name] = PLUGIN_UID_RE.exec(uid)!;
    if (typeof service === 'function') {
      const proxy = follow(service as Callback, name);
      followed.set(service, proxy);
      followed.set(proxy, proxy);
      return proxy;
    }
    followed.set(service, service);
    for (const [key, descriptor] of describeProperties(service as Record<string, unknown>)) {
      const { value, writable, configurable } = descriptor;
      if (typeof value !== 'function' || !(writable || configurable)) continue;
      Object.defineProperty(service, key, { ...descriptor, value: follow(value, name) });
    }
    return service;
  };
};

/** Answers as if the routes of a plugin aren't there */
const guardRoutes = (strapi: Core.Strapi, { starting, isOff, perform, guard }: Tools) => {
  // Strapi calls this for every route that it knows, also if anyone may use it
  const auth = strapi.get('auth') as unknown as Extendable['auth'];
  const authenticate = auth.authenticate.bind(auth);
  auth.authenticate = (ctx, next) => {
    const name = ownerOf(ctx.state.route);
    return isOff(name) ? ctx.notFound() : perform(name, () => authenticate(ctx, next));
  };

  // Otherwise the plugin would still let people in to the rest of the API
  const addStrategy = auth.register.bind(auth);
  auth.register = (type, strategy) =>
    addStrategy(
      type,
      starting.getStore() === undefined
        ? strategy
        : {
            ...strategy,
            authenticate: guard(strategy.authenticate.bind(strategy), () => ({
              authenticated: false,
            })),
          }
    );

  // Routes that a plugin adds while it starts don't say whose they are
  const server = strapi.server as unknown as Extendable['server'];
  const addRoutes = server.routes.bind(server);
  server.routes = (routes) => {
    const name = starting.getStore();
    if (name !== undefined) {
      for (const route of (Array.isArray(routes) ? routes : routes.routes) ?? []) {
        route.info = { ...route.info, [OWNER]: name };
      }
    }
    return addRoutes(routes);
  };

  const router = strapi.server.router as unknown as Extendable['router'];
  const register = router.register.bind(router);
  router.register = (path, methods, middleware, opts) => {
    // Without methods, it runs in front of the routes of others
    const otherwise = methods.length === 0 ? goOn : answerNotFound;
    const guarded = [middleware].flat().map((handler) => guard(handler as Callback, otherwise));
    return register(path, methods, guarded, opts);
  };

  const { app } = strapi.server;
  const use = app.use.bind(app);
  app.use = ((middleware: Middleware) => use(guard(middleware, goOn))) as typeof app.use;
};

/** Keeps a plugin from hearing about the tenant's content, and from doing scheduled work for them */
const guardListeners = (strapi: Core.Strapi, { starting, guard }: Tools) => {
  const documents = strapi.documents as unknown as Extendable['documents'];
  const useInDocuments = documents.use.bind(documents);
  documents.use = (middleware) => useInDocuments(guard(middleware, goOn));

  const lifecycles = strapi.db.lifecycles as unknown as Extendable['lifecycles'];
  const subscribe = lifecycles.subscribe.bind(lifecycles);
  lifecycles.subscribe = (subscriber) => {
    if (typeof subscriber === 'function') return subscribe(guard(subscriber as Callback, skip));
    const name = starting.getStore();
    if (name === undefined) return subscribe(subscriber);
    // Strapi also looks at which methods there are, and for which models, so leave the rest as it is
    return subscribe(
      new Proxy(subscriber, {
        get(target, key) {
          const value = Reflect.get(target, key);
          return typeof value === 'function' ? guard(value.bind(target), skip, name) : value;
        },
      })
    );
  };

  // A plugin removes its own function again, so remember what was added in its place
  const { eventHub } = strapi;
  const replaced = new WeakMap<Callback, Callback>();
  const replace = <T extends Callback>(listener: T): T => {
    const guarded = replaced.get(listener) ?? guard(listener, skip);
    if (guarded !== listener) replaced.set(listener, guarded);
    return guarded as T;
  };
  const find = <T extends Callback>(listener: T) => (replaced.get(listener) ?? listener) as T;
  const { on, off, subscribe: listen, unsubscribe } = eventHub;
  // Strapi's `once` uses these two
  eventHub.on = (event, listener) => on(event, replace(listener));
  eventHub.off = (event, listener) => off(event, find(listener));
  eventHub.subscribe = (subscriber) => listen(replace(subscriber));
  eventHub.unsubscribe = (subscriber) => unsubscribe(find(subscriber));

  const { cron } = strapi;
  const add = cron.add.bind(cron) as unknown as (tasks: Tasks) => typeof cron;
  cron.add = ((tasks: Tasks) => {
    // A plugin can also plan one later, in a request to one of its routes
    const planner = ownerOf(strapi.requestContext.get()?.state.route);
    const guardTask = (task: Callback) => guard(task, skip, planner);
    return add(
      Object.fromEntries(
        Object.entries(tasks).map(([key, value]) => [
          key,
          typeof value === 'function'
            ? guardTask(value.bind(tasks))
            : { ...value, task: guardTask(value.task.bind(value)) },
        ])
      )
    );
  }) as unknown as typeof cron.add;
};

/** Takes the plugin's permissions away from everyone, which also hides its links and content types */
const guardPermissions = (strapi: Core.Strapi, { isOff }: Tools) => {
  const isPermissionOff = ({ action, subject }: Permission) =>
    [action, subject].some((uid) => isOff(PLUGIN_UID_RE.exec(uid ?? '')?.[1]));

  // For admin users and their tokens. It changes what they may do, and not what is in the database, so
  // that an admin who edits a role in the meantime doesn't remove anything from it.
  const { hooks } = strapi.service('admin::permission').engine as unknown as Pick<
    Extendable,
    'hooks'
  >;
  hooks['before-format::validate.permission'].register(({ permission }) =>
    isPermissionOff(permission) ? false : undefined
  );

  // The admin panel asks for the ones in the database, to decide what to show
  const { routes } = strapi.admin.routes.admin as unknown as { routes?: AdminRoute[] };
  const route = routes?.find(({ handler }) => handler === 'authenticated-user.getOwnPermissions');
  if (!route)
    throw new Error("strapi-tenanted can't find Strapi's route for an admin's permissions");

  const hidePermissions: Middleware = async (ctx, next) => {
    await next();
    const body = ctx.body as { data?: Permission[] } | undefined;
    if (body?.data) ctx.body = { ...body, data: body.data.filter((own) => !isPermissionOff(own)) };
  };
  route.config = {
    ...route.config,
    middlewares: [...(route.config?.middlewares ?? []), hidePermissions],
  };
};
