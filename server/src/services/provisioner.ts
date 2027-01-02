import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { decryptJson, encryptJson } from '../utils/encryption';
import { RequestError } from '../utils/errors';
import { getService } from '../utils/get-service';
import { isDuplicate } from '../utils/is-duplicate';
import { untilAborted } from '../utils/until-aborted';
import {
  describeDatabase,
  isSameServer,
  normalizeHostname,
  validateNewTenant,
  validateTenantChanges,
} from '../utils/validation';

import type { Core } from '@strapi/strapi';
import type { PluginConfig } from '../config';
import type { ConfigOverrides, Hostnames, NewAdmin } from '../utils/validation';
import type { Tenant } from './registry';

/** Waits in the control database, encrypted, until the tenant has a database of its own */
type PendingAdmin = Omit<NewAdmin, 'password'> &
  ({ registrationToken: string } | { passwordHash: string });

type TenantRow = {
  tenantId: string;
  /** The tenant's uid */
  documentId: string;
  state: Tenant['state'];
  error: string | null;
  /** Where to go back to when a deleted tenant is restored */
  previousState: Tenant['state'] | null;
  /** When a deleted tenant is removed for good */
  purgeAt: Date | string | null;
  /** Whether the tenant has never been ready, so there is nothing to keep if it is deleted */
  isUnused: boolean | null;
  connection: string | null;
  /** Whether the plugin created the database, and so has to remove it as well */
  hasDatabase: boolean | null;
  storage: string | null;
  /** Whether the place for files was set up, and so has to be removed as well */
  hasStorage: boolean | null;
  config: string | null;
  admin: string | null;
  createdAt: string;
  updatedAt: Date | string;
};

export type TenantDetails = Hostnames & {
  id: string;
  status: Tenant['state'];
  error: string | null;
  /** Whether a server started to set it up, but never finished. It can be tried again then */
  isInterrupted: boolean;
  /**
   * Whether this server is still updating it after a change. It keeps running in the meantime. If that
   * fails, `error` says why. Another server doesn't know about it.
   */
  isUpdating: boolean;
  /** Until the tenant has been ready once. Deleting it then removes it straight away */
  isUnused: boolean;
  /** Only for deleted tenants: when they are removed for good */
  purgeAt: string | null;
  /** Which settings the tenant has instead of the shared ones. Not their values, which can be secret */
  configPaths: string[];
  /** The plugins that are off for this tenant */
  disabledPlugins: string[];
  createdAt: string;
};

type UserService = {
  exists(attributes: Record<string, unknown>): Promise<boolean>;
  create(attributes: Record<string, unknown>): Promise<{ id: number | string }>;
};
type AuthService = { hashPassword(password: string): Promise<string> };
type RoleService = { getSuperAdmin(): Promise<{ id: number | string }> };

const TENANT = 'plugin::strapi-tenanted.tenant';
const HOSTNAME = 'plugin::strapi-tenanted.hostname';

// Each one starts a second Strapi for a few seconds, so don't let a batch of them fill the memory
const MAX_CONCURRENT_JOBS = 2;
// A server that crashed can't say that it stopped working on a tenant. Until then, it says every few
// seconds that it still is, or that the tenant is waiting for its turn. The rest of the minute is for a
// server that is very busy, and for clocks that differ.
const ABANDONED_AFTER_MS = 60_000;
const HEARTBEAT_MS = 10_000;
// How long to wait before trying again to record how setting a tenant up went
const RECORD_AGAIN_MS = 1_000;
// For what a caller can be told straight away. It is checked again later.
const EARLY_CHECK_MS = 5_000;
// For a database that a tenant gets instead of its own one. Nothing changes if this takes longer.
const CONNECTION_CHECK_MS = 15_000;

// It keeps one of these while it is updated after a change
const KEPT_STATES: Tenant['state'][] = ['ready', 'paused'];

// Nothing is saved in the tenant's database while it is in one of these
const MOVABLE_STATES: Tenant['state'][] = ['paused', 'failed'];

const STATE_DESCRIPTIONS: Record<Tenant['state'], string> = {
  provisioning: 'is still being set up',
  ready: 'is running',
  failed: 'could not be set up',
  paused: 'is paused',
  deleted: 'is deleted',
  purging: 'is being removed for good',
};

/** From when a server must have shown that it's still working on a tenant */
const getAbandonedDate = () => new Date(Date.now() - ABANDONED_AFTER_MS);

/** Creates tenants and sets them up in the background, while the app keeps running */
const createProvisioner = ({ strapi }: { strapi: Core.Strapi }) => {
  const databases = getService(strapi, 'databases');
  const overrides = getService(strapi, 'overrides');
  const registry = getService(strapi, 'registry');
  const tenancy = getService(strapi, 'tenancy');
  const root = getService(strapi, 'root');
  const storage = getService(strapi, 'storage');
  const { controlHostnames, provisioning } =
    strapi.config.get<PluginConfig>('plugin::strapi-tenanted');

  // A job outlives the request that started it, so it must not use that request's transaction
  const runDetached = AsyncLocalStorage.snapshot();
  const queue: string[] = [];
  const jobs = new Map<string, Promise<void>>();
  const stopping = new AbortController();

  const tenants = () => strapi.db.query(TENANT);
  const update = (id: string, data: Partial<TenantRow>) =>
    tenants().update({ where: { tenantId: id }, data });

  const readConfig = ({ tenantId, config }: TenantRow): ConfigOverrides => {
    try {
      return config ? decryptJson<ConfigOverrides>(strapi, config) : {};
    } catch {
      throw new RequestError(
        409,
        `The settings of "${tenantId}" can't be read. Check "secrets.encryptionKey" in config/admin`
      );
    }
  };
  /** One whose settings can't be read still has to be in the list. The health check says what is wrong */
  const describeConfig = (
    row: TenantRow
  ): Pick<TenantDetails, 'configPaths' | 'disabledPlugins'> => {
    try {
      const config = readConfig(row);
      return {
        configPaths: overrides.listPaths(config),
        disabledPlugins: overrides.listDisabledPlugins(config),
      };
    } catch {
      return { configPaths: [], disabledPlugins: [] };
    }
  };
  const writeConfig = (config: ConfigOverrides): string | null =>
    Object.keys(config).length > 0 ? encryptJson(strapi, config) : null;

  const describe = async (rows: TenantRow[]): Promise<TenantDetails[]> => {
    const ids = rows.map(({ tenantId }) => tenantId);
    const all = await strapi.db
      .query(HOSTNAME)
      .findMany({ where: { tenantId: { $in: ids } }, orderBy: { id: 'asc' } });
    return rows.map((row) => {
      const { tenantId: id, state, error, isUnused, purgeAt, createdAt, updatedAt } = row;
      // The main one was added first
      const [hostname, ...associatedHostnames] = all
        .filter(({ tenantId }) => tenantId === id)
        .map(({ name }) => name);
      return {
        id,
        hostname,
        associatedHostnames,
        status: state,
        error: error ?? null,
        isInterrupted: state === 'provisioning' && new Date(updatedAt) < getAbandonedDate(),
        isUpdating: KEPT_STATES.includes(state) && (queue.includes(id) || jobs.has(id)),
        isUnused: isUnused === true,
        purgeAt: purgeAt ? new Date(purgeAt).toISOString() : null,
        ...describeConfig(row),
        createdAt,
      };
    });
  };

  const findRow = async (id: string): Promise<TenantRow> => {
    const row = await tenants().findOne({ where: { tenantId: id } });
    if (!row) throw new RequestError(404, `There is no tenant with the id "${id}"`);
    return row;
  };

  /** Throws if something other than the tenant itself uses one of the hostnames */
  const assertFree = async (names: string[], id: string) => {
    const reserved = controlHostnames.map(normalizeHostname);
    const taken = await strapi.db
      .query(HOSTNAME)
      .findOne({ where: { name: { $in: names }, tenantId: { $ne: id } } });
    const conflict = taken?.name ?? names.find((name) => reserved.includes(name));
    if (conflict) throw new RequestError(409, `The hostname "${conflict}" is already used`);
  };

  /** Runs a transaction that adds hostnames. The checks can't see what is added at the same time */
  const saveUnlessTaken = async (message: string, save: () => Promise<void>) => {
    try {
      await strapi.db.transaction(save);
    } catch (error) {
      if (!isDuplicate(error)) throw error;
      throw new RequestError(409, message);
    }
  };

  /** The main hostname and the others, without it if someone put it in both */
  const listNames = ({ hostname, associatedHostnames }: Hostnames): string[] => [
    ...new Set([hostname, ...associatedHostnames]),
  ];

  const addHostnames = async (id: string, names: Hostnames) => {
    // One by one, because the first one is the main one
    for (const name of listNames(names)) {
      await strapi.db.query(HOSTNAME).create({ data: { name, tenantId: id } });
    }
  };

  /** Asks which database a connection opens. Gives up if it can't be reached, or `signal` says so */
  const tryIdentify = (connection: Record<string, unknown>, signal?: AbortSignal) => {
    const identity = databases.identify(connection);
    return (signal ? untilAborted(signal, identity) : identity).catch(() => undefined);
  };

  /**
   * Throws if the control database or another tenant uses the same database.
   *
   * @param signal - when to stop waiting for the other databases
   */
  const assertSeparateDatabase = async (
    id: string,
    connection: Record<string, unknown>,
    signal?: AbortSignal
  ) => {
    const refuse = () => {
      throw new RequestError(409, 'Something else already uses that database');
    };
    const complete = tenancy.completeConnection;
    const nameOf = (other: Record<string, unknown>) =>
      String(complete(other).database).toLowerCase();

    const rows: TenantRow[] = await tenants().findMany({
      where: { tenantId: { $ne: id }, connection: { $notNull: true } },
    });
    // With another name, it can't be the same one, so there is no need to ask those servers. Always ask
    // about the control database: a setting that wins from the tenant's own would lead there.
    const others = rows
      .map((row) => decryptJson<Record<string, unknown>>(strapi, row.connection!))
      .filter((other) => nameOf(other) === nameOf(connection))
      .concat({});

    const described = describeDatabase(complete(connection));
    if (others.some((other) => describeDatabase(complete(other)) === described)) refuse();

    const identity = await databases.identify(connection);
    const identities = await Promise.all(
      // One that can't be reached now was only compared by its address
      others.map((other) => tryIdentify(other, signal))
    );
    if (identities.includes(identity)) refuse();
  };

  /**
   * Throws if a connection goes to another server with a password that is not meant for it. Otherwise
   * someone could send the address of a server of their own, and get the password there.
   *
   * @param known - whose password it uses, if `sent` is missing
   */
  const assertOwnPassword = (
    connection: Record<string, unknown>,
    known: Record<string, unknown>,
    sent: unknown
  ) => {
    const complete = tenancy.completeConnection;
    if (typeof sent !== 'string' && !isSameServer(complete(connection), complete(known))) {
      throw new RequestError(400, 'Send "connection.password" too, because this is another server');
    }
  };

  /**
   * Puts changes on top of a tenant's connection, and checks that the result still opens the tenant's
   * own content. That is either the database that they have now, or a copy of it.
   */
  const changeConnection = async (row: TenantRow, changes: Record<string, unknown>) => {
    const { tenantId: id, documentId: uid, state, isUnused } = row;
    const complete = tenancy.completeConnection;
    const current = row.connection
      ? decryptJson<Record<string, unknown>>(strapi, row.connection)
      : undefined;
    const connection = Object.fromEntries(
      Object.entries({ ...current, ...changes }).filter(([, value]) => value !== null)
    );
    // Without one of its own, it uses the shared password
    assertOwnPassword(connection, {}, connection.password);
    if (current) assertOwnPassword(connection, current, changes.password);

    const [identity, currentIdentity] = await Promise.all([
      databases.identify(connection).catch((error: Error) => {
        throw new RequestError(400, error.message);
      }),
      current && tryIdentify(current, AbortSignal.timeout(EARLY_CHECK_MS)),
    ]);
    // The current one often can't be opened, because its password has just changed on the server
    const isSameDatabase = currentIdentity
      ? currentIdentity === identity
      : current && describeDatabase(complete(current)) === describeDatabase(complete(connection));
    if (isSameDatabase) return { connection, isMove: false };

    // There is nothing to lose or to mix up yet for a tenant that has never worked
    if (!isUnused) {
      if (state === 'ready') {
        throw new RequestError(
          409,
          `That is another database. Pause "${id}" first, and then copy its database, so that nothing is saved in the old one in the meantime`
        );
      }
      if ((await databases.findOwner(connection)) !== uid) {
        throw new RequestError(
          409,
          `That database doesn't have the content of "${id}". Copy all tables of its current one first`
        );
      }
    }
    await assertSeparateDatabase(id, connection, AbortSignal.timeout(EARLY_CHECK_MS));
    return { connection, isMove: true };
  };

  /**
   * Brings a tenant's database up to date with the app. Strapi already does everything that a database
   * needs when it starts, so this starts another one that is limited to the tenant.
   */
  const migrate = (id: string, signal?: AbortSignal): Promise<void> =>
    new Promise((resolve, reject) => {
      const appDir = strapi.dirs.app.root;
      const pluginDir = path.dirname(
        createRequire(path.join(appDir, 'package.json')).resolve('strapi-tenanted/package.json')
      );
      const child = spawn(
        process.execPath,
        [path.join(pluginDir, 'dist/cli/strapi-tenanted.mjs'), '--child', strapi.dirs.dist.root],
        {
          cwd: appDir,
          env: { ...process.env, STRAPI_TENANT: id },
          // Nothing is sent to it, but it notices when this process is gone
          stdio: ['pipe', 'pipe', 'pipe'],
          signal,
          // One that hangs could ignore anything else
          killSignal: 'SIGKILL',
        }
      );

      let output = '';
      child.stdout.on('data', (chunk) => (output += chunk));
      child.stderr.on('data', (chunk) => (output += chunk));
      child.once('error', reject);
      child.once('close', (code) => {
        if (code === 0) {
          // Also if someone ran the command for it, after they corrected the app
          return resolve(registry.clearError(id).catch((error) => void strapi.log.error(error)));
        }
        if (!stopping.signal.aborted) {
          strapi.log.error(`[strapi-tenanted] Could not migrate "${id}"\n${output.trim()}`);
        }
        reject(new Error('Could not migrate the database. The server log says why'));
      });
    });

  /** Prepares the first admin user: ready to sign in with a password, or else with a link to choose one */
  const prepareAdmin = async ({ password, ...profile }: NewAdmin): Promise<PendingAdmin> => {
    if (!password) return { ...profile, registrationToken: crypto.randomBytes(20).toString('hex') };

    // Straight away, so the password itself is never stored
    const auth = strapi.service('admin::auth') as unknown as AuthService;
    return { ...profile, passwordHash: await auth.hashPassword(password) };
  };

  const addAdmin = async (admin: PendingAdmin) => {
    const users = strapi.service('admin::user') as unknown as UserService;
    // Someone who is in a database that the customer already had
    if (await users.exists({ email: admin.email })) return;

    const roles = strapi.service('admin::role') as unknown as RoleService;
    const { id: superAdminId } = await roles.getSuperAdmin();
    const { email, firstname, lastname } = admin;
    const profile = { email, firstname, lastname, roles: [superAdminId] };

    if ('registrationToken' in admin) {
      await users.create({
        ...profile,
        registrationToken: admin.registrationToken,
        isActive: false,
      });
      return;
    }
    // Strapi would hash a password that is passed to `create`, and this one already is
    await strapi.db.transaction(async () => {
      const { id } = await users.create({ ...profile, registrationToken: null, isActive: true });
      await strapi.db
        .query('admin::user')
        .update({ where: { id }, data: { password: admin.passwordHash } });
    });
  };

  /**
   * Does everything that is left to do for a tenant. When the signal says to stop, it doesn't begin
   * another step. A step that was already going can finish later, and is still recorded then.
   */
  const setUp = async (id: string, signal: AbortSignal, begin: (step: string) => void) => {
    const { connection, hasDatabase, isUnused, hasStorage, admin } = await findRow(id);
    if (!connection) {
      begin('creating the database');
      const created = await databases.create(id);
      const { count } = await tenancy.runInControlDatabase(() =>
        tenants().updateMany({
          where: { tenantId: id, connection: { $null: true } },
          data: { connection: encryptJson(strapi, created), hasDatabase: true },
        })
      );
      if (count === 0) {
        await databases.drop(created);
        throw new Error('The tenant was deleted, because this took too long');
      }
    } else if (isUnused && !hasDatabase) {
      begin('checking the database');
      await assertSeparateDatabase(id, decryptJson(strapi, connection));
    }
    signal.throwIfAborted();

    if (!hasStorage) {
      begin('preparing the storage');
      // Another server could have added the tenant
      await registry.refresh();
      await storage.setUp(registry.get(id)!);
      await tenancy.runInControlDatabase(() => update(id, { hasStorage: true }));
    }
    signal.throwIfAborted();

    begin('updating the database');
    // Also starts from the registry in the other process, so it has to be saved by now
    await provisioner.migrate(id, signal);
    signal.throwIfAborted();

    begin('adding the first users');
    await registry.refresh();
    await tenancy.assertMigrated(registry.get(id)!);
    await tenancy.run(id, async () => {
      await root.ensureSystemUser();
      if (admin) await addAdmin(decryptJson<PendingAdmin>(strapi, admin));
    });
  };

  /** Shows the other servers that this one is still working on its tenants */
  const beat = () =>
    tenancy.runInControlDatabase(() =>
      tenants().updateMany({
        where: { tenantId: { $in: [...queue, ...jobs.keys()] }, state: 'provisioning' },
        data: { updatedAt: new Date() },
      })
    );
  const heartbeat = setInterval(() => {
    if (queue.length === 0 && jobs.size === 0) return;
    beat().catch((error) => strapi.log.error(error));
  }, HEARTBEAT_MS);
  // It must not keep a command or a server from stopping
  heartbeat.unref();

  /**
   * Records how setting a tenant up went, however long that takes. The control database can be down, which
   * is often why it failed. Without this, the tenant would seem to be busy until it counts as abandoned.
   * @throws if it still can't be recorded when the server stops
   */
  const record = async (id: string, data: Partial<TenantRow>): Promise<void> => {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await provisioner.finish(id, data);
      } catch (error) {
        if (stopping.signal.aborted) throw error;
        if (attempt === 1) {
          const { message } = error as Error;
          strapi.log.error(
            `[strapi-tenanted] Could not record that "${id}" is ${data.state}, so this keeps trying: ${message}`
          );
        }
      }
      // When the server stops, it tries one last time
      await sleep(RECORD_AGAIN_MS, undefined, { signal: stopping.signal }).catch(() => {});
    }
  };

  const provisioner = {
    migrate,
    findRow,

    /**
     * Changes a tenant, but only from one of the given states. With "provisioning", that means one that
     * a server stopped working on.
     * @throws {RequestError} if it is in another state, or another request changed it first
     */
    async change(
      id: string,
      action: string,
      from: Tenant['state'][],
      data: Partial<TenantRow>
    ): Promise<void> {
      const { count } = await tenants().updateMany({
        where: {
          tenantId: id,
          // An empty list has to match nothing
          $or: [
            { state: { $in: from.filter((state) => state !== 'provisioning') } },
            ...(from.includes('provisioning')
              ? [{ state: 'provisioning', updatedAt: { $lt: getAbandonedDate() } }]
              : []),
          ],
        },
        // Strapi only updates the date by itself for single entries
        data: { error: null, updatedAt: new Date(), ...data },
      });
      if (count > 0) return;

      const { state } = await findRow(id);
      throw new RequestError(
        409,
        `Can't ${action} "${id}", because it ${STATE_DESCRIPTIONS[state]}`
      );
    },

    /**
     * Records how setting a tenant up went, unless it was deleted because this took too long. One that kept
     * running while it was updated after a change goes on, and only gets the error.
     */
    async finish(id: string, data: Partial<TenantRow>): Promise<void> {
      const { count } = await tenants().updateMany({
        where: { tenantId: id, state: 'provisioning' },
        data: { error: null, ...data },
      });
      if (count > 0) return;
      const error = data.error
        ? `The last change was saved, but updating the tenant after it failed: ${data.error}`
        : null;
      await tenants().updateMany({
        where: { tenantId: id, state: { $in: KEPT_STATES } },
        data: { error },
      });
    },

    list: (): Promise<TenantDetails[]> =>
      tenancy.runInControlDatabase(async () =>
        describe(await tenants().findMany({ orderBy: { tenantId: 'asc' } }))
      ),

    find: (id: string): Promise<TenantDetails> =>
      tenancy.runInControlDatabase(async () => (await describe([await findRow(id)]))[0]),

    /**
     * Adds a tenant and starts setting it up. This returns straight away with the status
     * "provisioning", which changes to "ready" or "failed" later.
     * @throws {RequestError} if the input is not valid or something is already taken
     */
    create: (input: unknown): Promise<{ tenant: TenantDetails; registrationToken?: string }> =>
      tenancy.runInControlDatabase(async () => {
        const {
          id,
          connection,
          admin,
          storage: settings,
          config: sentConfig = {},
          ...names
        } = validateNewTenant(input);

        if (!connection && !provisioning.connection) {
          throw new RequestError(
            400,
            'Send a "connection", or set "provisioning.connection" in the plugin\'s config'
          );
        }
        await assertFree(listNames(names), id);
        if (connection) {
          assertOwnPassword(connection, {}, connection.password);
          await untilAborted(
            AbortSignal.timeout(EARLY_CHECK_MS),
            assertSeparateDatabase(id, connection)
          ).catch((error) => {
            // If the database can't be reached yet, this is checked before anything in it changes
            if (error instanceof RequestError) throw error;
          });
        }
        await registry.refresh();
        storage.assertSeparate({ id, storage: settings }, registry.list());
        const config = overrides.change(id, {}, sentConfig);

        const pendingAdmin = admin && (await prepareAdmin(admin));
        const message = `The id "${id}" or one of the hostnames is already used`;
        await saveUnlessTaken(message, async () => {
          await tenants().create({
            data: {
              tenantId: id,
              state: 'provisioning',
              connection: connection ? encryptJson(strapi, connection) : null,
              storage: settings ? encryptJson(strapi, settings) : null,
              config: writeConfig(config),
              hasStorage: false,
              hasDatabase: false,
              isUnused: true,
              admin: pendingAdmin ? encryptJson(strapi, pendingAdmin) : null,
            },
          });
          await addHostnames(id, names);
        });

        // From now on, the hostnames say that the site is being set up
        await registry.refresh();
        provisioner.start(id);
        return {
          tenant: await provisioner.find(id),
          registrationToken:
            pendingAdmin && 'registrationToken' in pendingAdmin
              ? pendingAdmin.registrationToken
              : undefined,
        };
      }),

    /**
     * Changes a tenant's hostnames, settings and connection. What is not sent stays as it is. The plugin
     * doesn't copy a database: another one has to have the tenant's content already.
     * @throws {RequestError} if the input is not valid or something is already taken
     */
    update: (id: string, input: unknown): Promise<TenantDetails> =>
      tenancy.runInControlDatabase(async () => {
        const {
          config: sentConfig,
          connection: sentConnection,
          ...changes
        } = validateTenantChanges(input);
        const row = await findRow(id);
        await assertFree([changes.hostname ?? [], changes.associatedHostnames ?? []].flat(), id);

        const { error } = row;
        if (sentConfig) await registry.refresh();
        const changed =
          sentConnection &&
          (await untilAborted(
            AbortSignal.timeout(CONNECTION_CHECK_MS),
            changeConnection(row, sentConnection)
          ).catch((checkError: Error) => {
            if (checkError.name !== 'TimeoutError') throw checkError;
            const seconds = CONNECTION_CHECK_MS / 1000;
            throw new RequestError(400, `The database did not answer in ${seconds} seconds`);
          }));
        const isMove = changed?.isMove === true;
        const connection = changed && {
          connection: encryptJson(strapi, changed.connection),
          // The plugin didn't create the new one, so it must not remove it either
          ...(isMove && { hasDatabase: false }),
        };
        const hasNames = Object.keys(changes).length > 0;

        await saveUnlessTaken('One of the hostnames is already used', async () => {
          const from: Tenant['state'][] =
            isMove && !row.isUnused ? MOVABLE_STATES : ['ready', ...MOVABLE_STATES];
          await provisioner.change(id, 'change', from, { error });
          // Other changes to this tenant wait from here on, until this one is saved. So only now it's certain
          // what it has. What was read before can be out of date, and saving that would undo their change.
          const latest = await findRow(id);

          // The new one was made from the one that it had, and checked as a whole
          if (connection && latest.connection !== row.connection) {
            throw new RequestError(
              409,
              `Something else changed the connection of "${id}" at the same time. Try again`
            );
          }
          const config = sentConfig && {
            config: writeConfig(overrides.change(id, readConfig(latest), sentConfig)),
          };
          if (connection || config) await update(id, { ...connection, ...config });
          if (hasNames) {
            const [{ hostname, associatedHostnames }] = await describe([latest]);
            await strapi.db.query(HOSTNAME).deleteMany({ where: { tenantId: id } });
            await addHostnames(id, { hostname, associatedHostnames, ...changes });
          }
        });
        await registry.refresh();

        if (isMove && row.hasDatabase) {
          const { database } = decryptJson<{ database?: string }>(strapi, row.connection!);
          strapi.log.info(
            `[strapi-tenanted] "${id}" has another database now. The old one, "${database}", is still there, and the plugin won't remove it any more`
          );
        }

        const tenant = await provisioner.find(id);
        // Migrates it again while it keeps running, because that also runs the app's bootstrap. There,
        // the app can update settings that depend on the hostnames or the config.
        const isForApp = sentConfig || hasNames;
        if (!isForApp || tenant.status === 'failed') return tenant;
        provisioner.start(id);
        return provisioner.find(id);
      }),

    /**
     * Continues setting up a tenant that failed, or that a server stopped working on. Also tries again to
     * update one after a change, which keeps running.
     */
    retry: (id: string): Promise<TenantDetails> =>
      tenancy.runInControlDatabase(async () => {
        const { state, error } = await findRow(id);
        if (!error || !KEPT_STATES.includes(state)) {
          await provisioner.change(id, 'retry', ['failed', 'provisioning'], {
            state: 'provisioning',
          });
        }
        provisioner.start(id);
        return provisioner.find(id);
      }),

    /**
     * Adds a tenant to the queue in this process. If Strapi is still starting, the tenant has to wait
     * until it listens, because `strapi develop` compiles the project again just before that.
     */
    start(id: string): void {
      if (!queue.includes(id)) queue.push(id);
      const startNext = () => {
        if (jobs.size >= MAX_CONCURRENT_JOBS) return;
        // Two jobs for the same tenant would get in each other's way
        const index = queue.findIndex((queued) => !jobs.has(queued));
        if (index === -1) return;
        const [next] = queue.splice(index, 1);
        const job = runDetached(() =>
          tenancy.runInControlDatabase(() => provisioner.provision(next))
        ).finally(() => {
          jobs.delete(next);
          startNext();
        });
        jobs.set(next, job);
      };
      const { httpServer } = strapi.server;
      if (httpServer.listening) startNext();
      else httpServer.once('listening', startNext);
    },

    /** Sets a tenant up, and records how it went */
    async provision(id: string): Promise<void> {
      const { maxMinutes } = provisioning;
      const tooLong = new AbortController();
      let step = '';
      const timer = setTimeout(
        () =>
          tooLong.abort(
            new Error(`Stopped, because it took over ${maxMinutes} minutes. It was ${step}`)
          ),
        maxMinutes * 60_000
      );
      const signal = AbortSignal.any([tooLong.signal, stopping.signal]);

      try {
        signal.throwIfAborted();
        await untilAborted(
          signal,
          setUp(id, signal, (next) => {
            step = next;
          })
        );
        await record(id, { state: 'ready', isUnused: false, admin: null });
        strapi.log.info(`[strapi-tenanted] The tenant "${id}" is ready`);
      } catch (error) {
        const { message } = error as Error;
        strapi.log.error(`[strapi-tenanted] Could not set up the tenant "${id}": ${message}`);
        await record(id, { state: 'failed', error: message }).catch((recordError) =>
          strapi.log.error(recordError)
        );
      } finally {
        clearTimeout(timer);
      }
      await registry.refresh().catch(() => {});
    },

    /** Stops what this process is working on. Those tenants can be retried */
    async stop(): Promise<void> {
      stopping.abort(new Error('The server stopped before this was finished'));
      clearInterval(heartbeat);
      while (jobs.size > 0) await Promise.all(jobs.values());
    },
  };

  return provisioner;
};

export default createProvisioner;
