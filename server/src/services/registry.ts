import { normalizeHostname } from '../utils/validation';

import type { Core } from '@strapi/strapi';

export const TENANT_STATES = [
  'provisioning',
  'ready',
  'failed',
  'paused',
  'deleted',
  'purging',
] as const;

export type Tenant = {
  /** Names the tenant's database and folder, and is part of its token secrets, so it can't change */
  id: string;
  /**
   * Different for every tenant there has ever been, even if a new one gets the id of one that was
   * removed. Anything that must not carry over from one to the other depends on this.
   */
  uid: string;
  /** Where the tenant's Strapi is. Links use this one */
  hostname: string;
  /** Others that belong to the tenant, such as the one of their website. Only for looking it up */
  associatedHostnames: string[];
  /**
   * - `provisioning`: being set up or started again
   * - `deleted`: offline, and can be restored until its time is up
   * - `purging`: being removed for good
   */
  state: (typeof TENANT_STATES)[number];
  /** Encrypted. Missing until the tenant has a database */
  connection: string | null;
  /** Encrypted. Only for tenants that were created with it */
  storage: string | null;
  /** Encrypted. The settings that this tenant has instead of the shared ones */
  config: string | null;
  /**
   * Whether what is encrypted in their database has a key of its own. Not for a tenant from before there
   * were such keys, because nothing could read what they already have.
   */
  hasOwnKey: boolean;
};

const TENANTS_TABLE = 'strapi_tenanted_tenants';
const HOSTNAMES_TABLE = 'strapi_tenanted_hostnames';

// How long another server can take to notice that a tenant was paused or deleted
const MAX_AGE_MS = 10_000;
// How long a request waits for the list. After that, this server uses the one it has.
const MAX_WAIT_MS = 1_000;
// The tenant could have been added on another server, so look sooner. This is also how often requests
// for made-up hostnames can reach the database.
const MAX_MISSING_AGE_MS = 1_000;

/**
 * The list of tenants. It is kept in the control database, so every server sees a new tenant without
 * a restart, and in memory, so requests don't have to wait for it.
 */
const createRegistry = ({ strapi }: { strapi: Core.Strapi }) => {
  // The plugin replaces this property later, so hold on to the control database's own connection
  const control = strapi.db.connection;

  let tenants = new Map<string, Tenant>();
  let tenantsByHostname = new Map<string, Tenant>();
  let tenantsByAnyHostname = new Map<string, Tenant>();
  let refreshedAt = 0;
  let refreshing: Promise<void> | undefined;
  let isControlSlow = false;

  const table = (name: string) => {
    const { schema } = control.client.connectionSettings ?? {};
    return schema ? control(name).withSchema(schema) : control(name);
  };

  const read = async () => {
    // In this order, so that a tenant added in between is left out, not left without its hostnames
    const hostnames = await table(HOSTNAMES_TABLE).select('name', 'tenant_id').orderBy('id');
    // All columns, because after an update of the plugin, a new one can still be missing here
    const rows = await table(TENANTS_TABLE).select('*');

    tenants = new Map(
      rows.map((row) => {
        const { tenant_id: id, document_id: uid, state, connection, storage, config } = row;
        const hasOwnKey = Boolean(row.has_own_key);
        const tenant = { id, uid, state, connection, storage, config, hasOwnKey };
        return [id, { ...tenant, hostname: '', associatedHostnames: [] }];
      })
    );
    tenantsByHostname = new Map();
    tenantsByAnyHostname = new Map();
    for (const { name, tenant_id: id } of hostnames) {
      const tenant = tenants.get(id);
      if (!tenant) continue;
      // The main one was added first
      if (tenant.hostname) {
        tenant.associatedHostnames.push(name);
      } else {
        tenant.hostname = name;
        tenantsByHostname.set(name, tenant);
      }
      tenantsByAnyHostname.set(name, tenant);
    }
  };

  /** Reads the list again. Calls that overlap share one read */
  const refresh = (): Promise<void> => {
    refreshing ??= read()
      .then(() => {
        isControlSlow = false;
      })
      .finally(() => {
        refreshedAt = Date.now();
        refreshing = undefined;
      });
    return refreshing;
  };

  // Known tenants keep working if the control database is down
  const tryRefresh = () =>
    refresh().catch((error) => {
      strapi.log.error(`[strapi-tenanted] Could not read the list of tenants: ${error.message}`);
    });

  /** Reads the list again, but doesn't make requests wait for a control database that is slow or down */
  const refreshInTime = async () => {
    const refreshed = tryRefresh();
    if (isControlSlow) return;

    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        isControlSlow = true;
        resolve();
      }, MAX_WAIT_MS);
    });
    await Promise.race([refreshed, timeout]);
    clearTimeout(timer);
  };

  /** Finds a tenant for a request, after reading the list again if it could have changed */
  const findFresh = async (find: () => Tenant | undefined): Promise<Tenant | undefined> => {
    const age = Date.now() - refreshedAt;
    const state = find()?.state;

    if (state === 'ready') {
      if (age > MAX_AGE_MS) await refreshInTime();
    } else if (state === 'provisioning' || age > MAX_MISSING_AGE_MS) {
      await tryRefresh();
    }
    return find();
  };

  return {
    /** Reads the list for the first time. A new control database doesn't have the tables yet */
    async load(): Promise<void> {
      const { schema } = control.client.connectionSettings ?? {};
      const builder = schema ? control.schema.withSchema(schema) : control.schema;
      if (await builder.hasTable(HOSTNAMES_TABLE)) await refresh();
    },

    /** Waits for changes made before this call */
    async refresh(): Promise<void> {
      await refreshing?.catch(() => {});
      await refresh();
    },

    get: (id: string): Tenant | undefined => tenants.get(id),

    list: (): Tenant[] => [...tenants.values()],

    findByHostname(hostname: string): Promise<Tenant | undefined> {
      const name = normalizeHostname(hostname);
      return findFresh(() => tenantsByHostname.get(name));
    },

    /** Also finds a tenant by an associated hostname, for callers that only want to know whose it is */
    findByAnyHostname(hostname: string): Promise<Tenant | undefined> {
      const name = normalizeHostname(hostname);
      return findFresh(() => tenantsByAnyHostname.get(name));
    },

    findById: (id: string): Promise<Tenant | undefined> => findFresh(() => tenants.get(id)),
  };
};

export type Registry = ReturnType<typeof createRegistry>;

export default createRegistry;
