import { AsyncLocalStorage } from 'node:async_hooks';
import { setTimeout as sleep } from 'node:timers/promises';

import { createConnectionLimiter } from '../utils/connection-limiter';
import { decryptJson } from '../utils/encryption';
import { TenantEndedError, TenantNotReadyError, TenantRequiredError } from '../utils/errors';
import { findCallingPlugin } from '../utils/find-calling-plugin';
import { getServerMessage } from '../utils/get-server-message';
import { getService } from '../utils/get-service';
import { splitConnectionString } from '../utils/split-connection-string';
import { CONTROL_ID, normalizeHostname } from '../utils/validation';

import type { ServerResponse } from 'node:http';
import type { Core } from '@strapi/strapi';
import type { PluginConfig } from '../config';
import type { LimitedClient } from '../utils/connection-limiter';
import type { Tenant } from './registry';

type Database = Core.Strapi['db'];
type Connection = Database['connection'];
type DatabaseConstructor = new (config: Database['config']) => Database;

/** What the current request, cron job or script is working on. No tenant means the control database */
type Scope = {
  tenant?: Tenant;
  /** The scope that this one started in, if that is for the same tenant */
  outer?: Scope;
  /** What a request gets as its answer */
  response?: ServerResponse;
  /** Whether the request or job is done. Code that still runs then can't be trusted with a tenant */
  isOver?: boolean;
  /** Whether it belongs to a plugin that may go on afterwards, for as long as it likes */
  isKept?: boolean;
  /** The plugin that asked for something when it was over, if that is known */
  caller?: string;
};

const SCHEMA_TABLE = 'strapi_database_schema';
const FULL_WARNING_EVERY_MS = 60_000;
const CHECK_IDLE_EVERY_MS = 1_000;

/** A tenant's database, as this process has it open */
type Opened = {
  database: Database;
  /** What it was opened with, the way the registry has it */
  connection: string;
  /** Whether its tables were right for this version of the app */
  isMigrated: boolean;
};

const isOpen = (scope: Scope): boolean =>
  !scope.isOver || (scope.outer !== undefined && isOpen(scope.outer));

/**
 * Keeps track of which tenant the running code belongs to, and opens that tenant's database.
 *
 * The database in config/database is called the control database here. Strapi uses it to start, before
 * there is a request to take a tenant from. It also holds the root user and the list of tenants, but
 * none of their data. Once Strapi has started, it is only used for requests to a control hostname.
 *
 * Node.js remembers the tenant for everything that a request starts, including timers and queues that
 * live on after it. Those can go on to do work for other tenants, and would do it in the wrong database.
 * So a request's tenant can only be used until the request is over.
 */
const createTenancy = ({ strapi }: { strapi: Core.Strapi }) => {
  const registry = getService(strapi, 'registry');
  const { pool, maxConnections, controlHostnames } =
    strapi.config.get<PluginConfig>('plugin::strapi-tenanted');
  const controlNames = new Set(controlHostnames.map(normalizeHostname));

  const storage = new AsyncLocalStorage<Scope>();
  // By uid, because a new tenant can get the id of one that was removed
  const databases = new Map<string, Opened>();
  // Ones that a tenant doesn't use any more, but that are still busy with what was asked before
  const replaced = new Set<Database>();
  const controlConnection = strapi.db.connection;
  // A copy, because the plugin makes strapi.db.config give the current tenant's settings
  const controlConfig = { ...strapi.db.config.connection };
  // Outside of any request, and so outside of any transaction too
  const runDetached = AsyncLocalStorage.snapshot();

  // Set when Strapi stops. A job that is still going can ask for a connection just after its pool has
  // turned everyone away, and would then wait for a minute, along with the whole process.
  let isClosing = false;

  let warnedAt = 0;
  const connections = createConnectionLimiter(maxConnections, () => {
    if (Date.now() - warnedAt < FULL_WARNING_EVERY_MS) return;
    warnedAt = Date.now();
    strapi.log.warn(
      `[strapi-tenanted] All ${maxConnections} database connections for tenants are in use, so some have to wait. "maxConnections" in the plugin's config sets how many there are`
    );
  });

  // With STRAPI_TENANT set, the whole process belongs to one tenant, including while it starts. It is
  // how tenants are migrated, and it makes Strapi's own commands work on a tenant's database.
  let pinned: Scope | undefined;

  const getScope = (): Scope | undefined => storage.getStore() ?? pinned;
  const current = (): Tenant | undefined => getScope()?.tenant;

  const getTenant = (id: string): Tenant => {
    const tenant = registry.get(id);
    if (!tenant) throw new Error(`There is no tenant with the id "${id}"`);
    return tenant;
  };

  /** Leaves out the tenants that this process is not for */
  const onlyServed = (tenant: Tenant | undefined): Tenant | undefined =>
    pinned && pinned.tenant?.id !== tenant?.id ? undefined : tenant;

  /** Fills in what a connection leaves out from the one in config/database */
  const completeConnection = (connection: Record<string, unknown>): Record<string, unknown> => {
    const { client, connection: settings } = controlConfig;
    if (typeof settings !== 'object' || settings === null) {
      throw new Error(
        'strapi-tenanted needs an object in connection.connection in config/database'
      );
    }
    const shared = {
      ...settings,
      // Strapi hides the password from being listed, so spreading the settings leaves it out
      password: (settings as { password?: unknown }).password,
    };
    if (client !== 'postgres') return { ...shared, ...connection };

    const split = (part: Record<string, unknown>) =>
      splitConnectionString(part, strapi.dirs.app.root);
    return { ...split(shared), ...split(connection) };
  };

  // Strapi's own class sets up drivers the way it needs, such as how MySQL returns booleans
  const openDatabase = (connection: Record<string, unknown>): Database => {
    const { config } = strapi.db;
    const TenantDatabase = strapi.db.constructor as DatabaseConstructor;
    const open = (settings: object) =>
      new TenantDatabase({
        ...config,
        connection: {
          ...controlConfig,
          connection: completeConnection(connection),
          ...settings,
        } as Database['config']['connection'],
      });
    // A file has no limit, and only allows one connection
    if (controlConfig.client === 'sqlite') return open({});

    const settings = { ...controlConfig.pool, ...pool } as PluginConfig['pool'] & {
      validate?: (connection: object) => unknown;
    };
    const member = connections.join();
    const database = open({
      pool: {
        ...settings,
        validate: (raw: object) =>
          member.mayKeep(raw) && (settings.validate ? settings.validate(raw) : true),
      },
    });
    member.attach(database.connection.client as LimitedClient);
    return database;
  };

  /** Closes a database when nothing uses it any more */
  const closeWhenIdle = async (database: Database): Promise<void> => {
    replaced.add(database);
    const { pool } = database.connection.client;
    do {
      // At least once, because a query can be ready to run without having a connection yet
      await sleep(CHECK_IDLE_EVERY_MS, undefined, { ref: false });
    } while (!isClosing && pool.numUsed() + pool.numPendingAcquires() > 0);
    // `close` does it then
    if (isClosing) return;
    await database.destroy();
    replaced.delete(database);
  };

  /** The tenant's connection as it is now. The running code can have an older version of the tenant */
  const getLatestConnection = (tenant: Tenant): string | null => {
    const latest = registry.get(tenant.id);
    return (latest?.uid === tenant.uid ? latest : tenant).connection;
  };

  /** The tenant's database, if it is open and the tenant didn't get another connection since */
  const findOpened = (tenant: Tenant): Opened | undefined => {
    const opened = databases.get(tenant.uid);
    return opened?.connection === getLatestConnection(tenant) ? opened : undefined;
  };

  const getOpened = (tenant: Tenant): Opened => {
    const opened = findOpened(tenant);
    if (opened) return opened;

    const connection = getLatestConnection(tenant);
    if (!connection) throw new TenantNotReadyError(tenant.id, 'it has no database yet');
    const next = {
      database: openDatabase(decryptJson(strapi, connection)),
      connection,
      isMigrated: false,
    };
    const previous = databases.get(tenant.uid);
    databases.set(tenant.uid, next);
    if (previous) {
      runDetached(() => closeWhenIdle(previous.database)).catch((error) => strapi.log.error(error));
    }
    return next;
  };

  const assertExists = ({ id, uid }: Tenant) => {
    if (registry.get(id)?.uid !== uid) throw new Error(`The tenant "${id}" was removed`);
  };

  const assertOpen = () => {
    const scope = getScope();
    if (!scope) return;
    const { tenant, isKept, caller } = scope;
    if (!isOpen(scope)) {
      throw new TenantEndedError(tenant?.id, caller ?? findCallingPlugin(strapi));
    }
    // A request ends long before that
    if (isKept && tenant) assertExists(tenant);
  };

  /** The database to use here, or none for the control database. Throws if that isn't clear */
  const getCurrentDatabase = (): Database | undefined => {
    const scope = getScope();
    assertOpen();
    if (scope?.tenant) {
      if (isClosing) throw new Error('Strapi is stopping, so its databases are closed');
      return getOpened(scope.tenant).database;
    }
    if (!scope && strapi.isLoaded) throw new TenantRequiredError();
    return undefined;
  };

  /** Runs a callback for a tenant. With a response, it is only over when that has been sent as well */
  const runInScope = <T>(
    tenant: Tenant | undefined,
    callback: () => T,
    response?: ServerResponse
  ): T => {
    const outer = getScope();
    const isSameTenant = outer !== undefined && outer.tenant?.uid === tenant?.uid;
    const scope: Scope = {
      tenant,
      response,
      outer: isSameTenant && isOpen(outer) ? outer : undefined,
    };
    const end = () => {
      scope.isOver = true;
    };
    const finish = () => {
      if (response && !response.closed) response.once('close', end);
      else end();
    };

    let result: T;
    try {
      result = storage.run(scope, callback);
    } catch (error) {
      finish();
      throw error;
    }
    // Not for everything with a `then`, because calling that on a query runs it
    if (result instanceof Promise) return result.finally(finish) as T;
    finish();
    return result;
  };

  const enter = <T>(
    tenant: Tenant | undefined,
    callback: () => T,
    response?: ServerResponse
  ): T => {
    // Strapi would send the new tenant's queries to the transaction, which is on the old one's database
    if (strapi.db.inTransaction() && tenant?.id !== current()?.id) {
      throw new Error('Cannot switch tenant inside a database transaction');
    }
    return runInScope(tenant, callback, response);
  };

  const run = <T>(id: string, callback: () => T): T => {
    if (pinned && pinned.tenant?.id !== id) {
      const only = pinned.tenant ? `the tenant "${pinned.tenant.id}"` : 'the control database';
      throw new Error(`This process only works on ${only}, not the tenant "${id}"`);
    }
    return enter(getTenant(id), callback);
  };

  const tenancy = {
    /** Reads the list of tenants, and the one that this process is limited to */
    async load(): Promise<void> {
      await registry.load();
      const id = process.env.STRAPI_TENANT;
      if (id) pinned = id === CONTROL_ID ? {} : { tenant: getTenant(id) };
    },

    isPinned: () => pinned !== undefined,

    /** The tenant that the running code belongs to */
    current,

    /** The same, but not if that is only because the whole process belongs to one tenant */
    currentInScope: (): Tenant | undefined => storage.getStore()?.tenant,

    /** The id of whoever the running code works for, which can also be the control database */
    currentId(): string | undefined {
      const scope = getScope();
      return scope && isOpen(scope) ? (scope.tenant?.id ?? CONTROL_ID) : undefined;
    },

    /** The tenants to do scheduled work for */
    listReady: (): Tenant[] =>
      registry
        .list()
        .filter(({ id, state }) => state === 'ready' && (!pinned || pinned.tenant?.id === id)),

    /** Whether the running code belongs to a request to a control hostname, or to a command for it */
    isControl(): boolean {
      const scope = getScope();
      return scope !== undefined && !scope.tenant;
    },

    /** Runs a callback as a tenant. Everything it awaits uses that tenant's database */
    run,

    /** Runs the rest of a request. It is over when the work is done and the answer has been sent */
    runRequest: <T>(tenant: Tenant | undefined, response: ServerResponse, next: () => T): T =>
      enter(tenant, next, response),

    /** Gives up on the request that the running code belongs to, if it has not been answered yet */
    abandonRequest(): void {
      for (let scope = getScope(); scope; scope = scope.outer) {
        const { response } = scope;
        if (!response || response.closed) continue;
        if (response.headersSent) response.destroy();
        else response.writeHead(500).end();
      }
    },

    /**
     * Ties a callback to the current tenant, for work that goes on after the request, such as a job in
     * a queue. It can be called at any time and from anywhere, also while working for another tenant.
     */
    bind<Args extends unknown[], T>(callback: (...args: Args) => T): (...args: Args) => T {
      const scope = getScope();
      if (!scope) throw new TenantRequiredError();
      assertOpen();
      const { tenant } = scope;
      return (...args) => {
        if (tenant) assertExists(tenant);
        return runDetached(() => runInScope(tenant, () => callback(...args)));
      };
    },

    /**
     * Like `bind`, but for work that Strapi starts and doesn't wait for. It stays where it is called,
     * so it can still be part of a transaction.
     */
    prolong<Args extends unknown[], T>(callback: (...args: Args) => T): (...args: Args) => T {
      const scope = getScope();
      if (!scope || !isOpen(scope)) return callback;
      return (...args) => runInScope(scope.tenant, () => callback(...args));
    },

    /**
     * Runs a callback for the tenant of a request that can be over by now. Only for what Strapi, or a
     * plugin in `backgroundWork`, is known to do that late: other code could have been started by one
     * tenant, and be working for another.
     */
    reopen<T>(callback: () => T): T {
      const scope = getScope();
      return scope ? runInScope(scope.tenant, callback) : callback();
    },

    /**
     * Runs a part of a plugin in `backgroundWork`. What it starts can go on for the same tenant when the
     * request is over, also if nothing waits for it. The callback gets a function for what isn't the
     * plugin's own work, such as the rest of the request.
     */
    keepOpen<T>(callback: (leave: <Rest>(rest: () => Rest) => Rest) => T): T {
      const scope = getScope();
      if (!scope) return callback((rest) => rest());
      const { tenant, response } = scope;
      return storage.run({ tenant, response, isKept: true }, () =>
        callback((rest) => storage.run(scope, rest))
      );
    },

    /**
     * Runs a callback the way Strapi itself runs, before there are any tenants: in the control database,
     * with the shared config, and for as long as it likes.
     */
    runAsStrapi: <T>(callback: () => T): T => storage.run({}, callback),

    /**
     * Runs a callback that makes something for all tenants, for code that a tenant may have started. It
     * doesn't know about that tenant, and what it starts can't go on afterwards.
     */
    runForEveryone: <T>(callback: () => T): T => runDetached(() => runInScope(undefined, callback)),

    /**
     * Remembers which plugin asks for something after its request, for the error that it will get. By then,
     * Node.js often doesn't know any more who asked, because nobody waits for the answer.
     */
    noteCaller(): void {
      const scope = storage.getStore();
      if (!scope || isOpen(scope)) return;
      const caller = findCallingPlugin(strapi);
      if (caller) storage.enterWith({ ...scope, caller });
    },

    /** Throws if the running code belongs to a request or job that is over */
    assertOpen,

    /** Runs a callback as each tenant in turn. If it fails for one, the others still run */
    async runForEach(callback: (tenant: Tenant) => unknown): Promise<void> {
      if (!pinned) await registry.refresh();
      const tenants = pinned
        ? [pinned.tenant].filter((tenant) => tenant !== undefined)
        : registry.list().filter(({ state }) => state === 'ready');

      const errors: unknown[] = [];
      for (const tenant of tenants) {
        try {
          await run(tenant.id, () => callback(tenant));
        } catch (error) {
          errors.push(new Error(`Failed for tenant "${tenant.id}"`, { cause: error }));
        }
      }
      if (errors.length > 0) {
        throw new AggregateError(
          errors,
          `Failed for ${errors.length} of ${tenants.length} tenants`
        );
      }
    },

    /** Runs a callback on the control database, which has the root user and the list of tenants */
    runInControlDatabase: <T>(callback: () => T): T => enter(undefined, callback),

    isControlHostname: (hostname: string): boolean =>
      !pinned?.tenant && controlNames.has(normalizeHostname(hostname)),

    isControlId: (id: string): boolean => !pinned?.tenant && id === CONTROL_ID,

    findByHostname: async (hostname: string): Promise<Tenant | undefined> =>
      onlyServed(await registry.findByHostname(hostname)),

    findByAnyHostname: async (hostname: string): Promise<Tenant | undefined> =>
      onlyServed(await registry.findByAnyHostname(hostname)),

    findById: async (id: string): Promise<Tenant | undefined> =>
      onlyServed(await registry.findById(id)),

    /**
     * Throws unless the tenant's database answers, and its tables match the content types in this
     * version of the app
     */
    async checkDatabase(tenant: Tenant): Promise<void> {
      let opened: Opened;
      let row: { hash?: string } | undefined;
      try {
        opened = getOpened(tenant);
        row = await opened.database
          .getConnection(SCHEMA_TABLE)
          .select('hash')
          .orderBy('time', 'desc')
          .first();
      } catch (error) {
        const reason = getServerMessage(error) ?? (error as Error).message;
        throw new TenantNotReadyError(tenant.id, `its database can't be read (${reason})`);
      }

      const { schema } = strapi.db;
      if (row?.hash !== schema.schemaStorage.hashSchema(schema.schema)) {
        throw new TenantNotReadyError(
          tenant.id,
          'its tables do not match this version of the app. Run "strapi-tenanted migrate"'
        );
      }
      opened.isMigrated = true;
    },

    /** The same, but it only looks until it has been right once, so it is fast enough for each request */
    async assertMigrated(tenant: Tenant): Promise<void> {
      if (!findOpened(tenant)?.isMigrated) await tenancy.checkDatabase(tenant);
    },

    /** Used by strapi.db for every query */
    getConnection: (): Connection => getCurrentDatabase()?.connection ?? controlConnection,

    /** Where the current database is, and the user and password for it */
    getConnectionSettings: (): Database['config']['connection']['connection'] =>
      (getCurrentDatabase()?.config.connection ?? controlConfig).connection,

    completeConnection,
    openDatabase,

    /** Closes one tenant's connections */
    async disconnect(tenant: Tenant): Promise<void> {
      const opened = databases.get(tenant.uid);
      databases.delete(tenant.uid);
      await opened?.database.destroy();
    },

    /** Closes every tenant's connections, and gives strapi.db its own one back */
    async close(): Promise<void> {
      isClosing = true;
      const all = [...[...databases.values()].map(({ database }) => database), ...replaced];
      await Promise.all(all.map((database) => database.destroy()));
      databases.clear();
      replaced.clear();
      strapi.db.connection = controlConnection;
    },
  };

  return tenancy;
};

export type Tenancy = ReturnType<typeof createTenancy>;

export default createTenancy;
