import type { Core } from '@strapi/strapi';
import type { PluginConfig } from '../config';
import type { Tenant } from '../services/registry';
import type { Tenancy } from '../services/tenancy';

type Service = Record<PropertyKey, unknown>;
type Method = (...args: unknown[]) => unknown;
/** Where Strapi keeps its services. It has another one for its controllers, which works the same */
type ServiceRegistry = {
  keys(): string[];
  /** Creates the service the first time, and gives everyone the same one after that */
  get(uid: string): Service | undefined;
  set(uid: string, service: unknown): ServiceRegistry;
  extend(uid: string, change: (current: Service) => Service): ServiceRegistry;
};

/** Everything that a service has, including the methods that it gets from a class */
const describeProperties = (service: Service): Map<PropertyKey, PropertyDescriptor> => {
  const found = new Map<PropertyKey, PropertyDescriptor>();
  for (
    let source: object | null = service;
    source && source !== Object.prototype;
    source = Object.getPrototypeOf(source)
  ) {
    for (const key of Reflect.ownKeys(source)) {
      if (!found.has(key)) found.set(key, Object.getOwnPropertyDescriptor(source, key)!);
    }
  }
  found.delete('constructor');
  return found;
};

/**
 * Makes a service use the current tenant's own copy of it, each time that something in it is used.
 *
 * This changes the service itself, and doesn't put something else in its place. Plugins look their
 * services up once and hold on to them, and an app can replace a method of one.
 */
const followTenant = (
  uid: string,
  service: Service,
  findOwn: () => Service | undefined
): Service => {
  // A service can also be a single function
  if (typeof service === 'function') {
    return new Proxy(service as unknown as Method, {
      apply: (method, self, args) =>
        Reflect.apply((findOwn() as unknown as Method | undefined) ?? method, self, args),
    }) as unknown as Service;
  }

  for (const [key, descriptor] of describeProperties(service)) {
    const { enumerable } = descriptor;
    let { value } = descriptor;

    if (!descriptor.configurable && Object.hasOwn(service, key)) {
      // Such as the mark that Strapi puts on controllers. It is the same in every copy
      if (typeof value !== 'function' && descriptor.writable === false) continue;
      throw new Error(
        `strapi-tenanted can't give each tenant their own "${uid}", because its "${String(key)}" can't be replaced. Take this plugin out of "separateMemory"`
      );
    }

    if (typeof value === 'function') {
      const follow = new Proxy(value as Method, {
        apply(method, self, args) {
          const own = findOwn();
          const ownMethod = own?.[key];
          return typeof ownMethod === 'function'
            ? Reflect.apply(ownMethod, own, args)
            : Reflect.apply(method, self, args);
        },
      });
      Object.defineProperty(service, key, {
        configurable: true,
        enumerable,
        writable: true,
        value: follow,
      });
      continue;
    }

    Object.defineProperty(service, key, {
      configurable: true,
      enumerable,
      get() {
        const own = findOwn();
        if (own) return own[key];
        return descriptor.get ? descriptor.get.call(this) : value;
      },
      set(next) {
        const own = findOwn();
        if (own) own[key] = next;
        else if (descriptor.set) descriptor.set.call(this, next);
        else value = next;
      },
    });
  }
  return service;
};

const isolateRegistry = (
  registry: ServiceRegistry,
  tenancy: Tenancy,
  isSeparate: (uid: string) => boolean
) => {
  const original = { ...registry };
  // By the tenant's uid, because a new tenant can get the id of one that was removed
  const copies = new Map<
    string,
    Pick<Tenant, 'config' | 'connection'> & { services: Map<string, Service | undefined> }
  >();
  // The services that everyone gets, which look for the tenant's own
  const followers = new WeakSet<object>();

  /** Changes which service the registry gives out, without creating it first */
  const replace = (uid: string, service: Service | undefined) =>
    original.extend.call({ ...original, get: () => ({}) }, uid, () => service as Service);

  const createOwn = (uid: string): Service | undefined => {
    const shared = original.get(uid);
    // The registry creates a service again if it doesn't have one
    replace(uid, undefined);
    try {
      const own = original.get(uid);
      // Not everything is made by a function. An object is the same one each time
      return own && followers.has(own) ? undefined : own;
    } finally {
      replace(uid, shared);
    }
  };

  const findOwn = (uid: string): Service | undefined => {
    const tenant = tenancy.current();
    if (!tenant) return undefined;

    let own = copies.get(tenant.uid);
    const { config, connection } = tenant;
    // A service can have read the tenant's settings when it was created, or remember what is in a
    // database that the tenant doesn't use any more
    if (!own || own.config !== config || own.connection !== connection) {
      own = { config, connection, services: new Map() };
      copies.set(tenant.uid, own);
    }
    if (!own.services.has(uid)) own.services.set(uid, createOwn(uid));
    return own.services.get(uid);
  };

  registry.get = (uid) => {
    const service = tenancy.current()
      ? tenancy.runForEveryone(() => original.get(uid))
      : original.get(uid);
    if (!service || !isSeparate(uid) || followers.has(service)) return service;

    const follower = followTenant(uid, service, () => findOwn(uid));
    followers.add(follower);
    if (follower !== service) replace(uid, follower);
    return follower;
  };

  registry.set = (uid, service) => {
    for (const { services } of copies.values()) services.delete(uid);
    original.set(uid, service);
    return registry;
  };

  registry.extend = (uid, change) => {
    original.extend.call(registry, uid, (current) => {
      const changed = change(current);
      // What it adds is for everyone. What it took over still looks for the tenant's own
      if (isSeparate(uid)) followers.add(changed);
      return changed;
    });
    return registry;
  };
};

/**
 * Strapi creates each service and controller once, for everyone, when something first asks for it. That
 * can be the request of a tenant, and what the service reads while it is created would then be about
 * that tenant. So this creates them without one.
 *
 * Some plugins also remember things in their services, such as settings from the database. The ones in
 * `separateMemory` get services of their own for each tenant.
 */
export const isolateMemory = (strapi: Core.Strapi, tenancy: Tenancy) => {
  const { separateMemory } = strapi.config.get<PluginConfig>('plugin::strapi-tenanted');
  const registries = ['services', 'controllers'].map(
    (name) => strapi.get(name as 'services') as unknown as ServiceRegistry
  );
  const isIn = (uid: string, namespace: string) => uid.startsWith(`${namespace}.`);

  const names = Object.keys(strapi.plugins);
  for (const namespace of separateMemory) {
    if (!registries.some((registry) => registry.keys().some((uid) => isIn(uid, namespace)))) {
      throw new Error(
        `strapi-tenanted can't find "${namespace}" from "separateMemory" in this app, or it has no services`
      );
    }
    const position = names.indexOf(namespace.replace('plugin::', ''));
    if (position !== -1 && position < names.indexOf('strapi-tenanted')) {
      throw new Error(
        `"${namespace}" from "separateMemory" starts before strapi-tenanted, so it could already hold on to services for everyone. Put strapi-tenanted first in config/plugins. It doesn't work for Strapi's own plugins`
      );
    }
  }

  for (const registry of registries) {
    isolateRegistry(registry, tenancy, (uid) =>
      separateMemory.some((namespace) => isIn(uid, namespace))
    );
  }
};
