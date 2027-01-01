import type { Core } from '@strapi/strapi';
import type { Tenancy } from '../services/tenancy';

type Connection = Core.Strapi['db']['connection'];

/**
 * Swaps strapi.db.connection for a stand-in that finds the current tenant's connection each time it
 * is used. Strapi builds every query from this property, raw SQL included, so nothing else has to
 * know about tenants.
 */
export const isolateDatabase = (strapi: Core.Strapi, tenancy: Tenancy) => {
  const { db } = strapi;

  db.connection = new Proxy((() => undefined) as unknown as Connection, {
    apply: (_target, _this, args) => Reflect.apply(tenancy.getConnection(), undefined, args),
    get(_target, key) {
      const connection = tenancy.getConnection();
      const value = Reflect.get(connection, key, connection);
      return typeof value === 'function' ? value.bind(connection) : value;
    },
    has: (_target, key) => Reflect.has(tenancy.getConnection(), key),
    set: (_target, key, value) => Reflect.set(tenancy.getConnection(), key, value),
  });

  const query = db.query.bind(db);
  db.query = ((uid) => {
    tenancy.noteCaller();
    return query(uid);
  }) as typeof db.query;
  Object.defineProperty(strapi, 'documents', {
    configurable: true,
    value: new Proxy(strapi.documents, {
      apply(target, self, args) {
        tenancy.noteCaller();
        return Reflect.apply(target, self, args);
      },
    }),
  });

  // Code that connects by itself reads these, such as a plugin that makes backups. It is the same object
  // as in strapi.config, so this covers both.
  const { connection } = db.config;
  const settings = Object.getOwnPropertyDescriptor(connection, 'connection')!;
  Object.defineProperty(connection, 'connection', {
    configurable: true,
    enumerable: true,
    get: () => tenancy.getConnectionSettings(),
  });

  // Strapi prepares each new connection through strapi.db. The control database can need another one at
  // any time, such as while working for a tenant, and it would hang if that was refused.
  const { dialect } = db;
  const initialize = dialect.initialize.bind(dialect);
  dialect.initialize = (connection) => tenancy.runAsStrapi(() => initialize(connection));

  const destroy = db.destroy.bind(db);
  db.destroy = async () => {
    // Work that started when a transaction finished can still be using a tenant's connection
    await db.settleTransactionHooks();
    await tenancy.close();
    Object.defineProperty(connection, 'connection', settings);
    await destroy();
  };
};
