import { AsyncLocalStorage } from 'node:async_hooks';

import { decryptJson } from '../utils/encryption';
import { TenantNotReadyError } from '../utils/errors';
import { getService } from '../utils/get-service';

import type { Core } from '@strapi/strapi';
import type { PluginConfig } from '../config';
import type { TenantDetails } from './provisioner';

const TENANT = 'plugin::strapi-tenanted.tenant';
const HOSTNAME = 'plugin::strapi-tenanted.hostname';
const TICKET = 'plugin::strapi-tenanted.ticket';
const JOB = 'plugin::strapi-tenanted.job';

const DAY_MS = 24 * 60 * 60_000;
// If a removal fails, or its server stops, any server can try again after this
const PURGE_RETRY_MS = 60 * 60_000;

/** Pauses and deletes tenants, and removes deleted ones for good when their time is up */
const createLifecycle = ({ strapi }: { strapi: Core.Strapi }) => {
  const databases = getService(strapi, 'databases');
  const provisioner = getService(strapi, 'provisioner');
  const registry = getService(strapi, 'registry');
  const storage = getService(strapi, 'storage');
  const tenancy = getService(strapi, 'tenancy');
  const { keepDeletedForDays } = strapi.config.get<PluginConfig>('plugin::strapi-tenanted');

  // A removal can go on after the request that started it
  const runDetached = AsyncLocalStorage.snapshot();

  /**
   * Starts a tenant again, after migrating it if the app changed while it was off
   * @param isUnfinished - whether it still has to be updated after an earlier change
   */
  const start = async (id: string, isUnfinished = false): Promise<TenantDetails> => {
    await registry.refresh();
    try {
      await tenancy.assertMigrated(registry.get(id)!);
      await provisioner.finish(id, { state: 'ready' });
      // While it runs, like after the change itself
      if (isUnfinished) provisioner.start(id);
    } catch (error) {
      if (!(error instanceof TenantNotReadyError)) throw error;
      provisioner.start(id);
    }
    await registry.refresh();
    return provisioner.find(id);
  };

  const lifecycle = {
    /** Takes a tenant offline and stops its scheduled jobs. Nothing is lost */
    pause: (id: string): Promise<TenantDetails> =>
      tenancy.runInControlDatabase(async () => {
        // Pausing doesn't change what still has to be done
        const { error } = await provisioner.findRow(id);
        await provisioner.change(id, 'pause', ['ready'], { state: 'paused', error });
        await registry.refresh();
        return provisioner.find(id);
      }),

    resume: (id: string): Promise<TenantDetails> =>
      tenancy.runInControlDatabase(async () => {
        const { error } = await provisioner.findRow(id);
        await provisioner.change(id, 'resume', ['paused'], { state: 'provisioning' });
        return start(id, error !== null);
      }),

    /**
     * Takes a tenant offline and plans its removal. Until then, its database, files, id and hostnames
     * are kept, so `restore` can bring it back.
     */
    delete: (id: string): Promise<TenantDetails> =>
      tenancy.runInControlDatabase(async () => {
        const { state, isUnused } = await provisioner.findRow(id);
        // There is nothing to keep of a tenant that has never worked
        const keepFor = isUnused ? 0 : keepDeletedForDays * DAY_MS;

        // Only from the state that was just read, because that is the one to go back to
        const allowed = ['ready', 'paused', 'failed', 'provisioning'] as const;
        await provisioner.change(
          id,
          'delete',
          allowed.filter((name) => name === state),
          { state: 'deleted', previousState: state, purgeAt: new Date(Date.now() + keepFor) }
        );
        await registry.refresh();

        const tenant = await provisioner.find(id);
        if (isUnused) void runDetached(() => lifecycle.purge(id));
        return tenant;
      }),

    /** Brings a deleted tenant back the way it was */
    restore: (id: string): Promise<TenantDetails> =>
      tenancy.runInControlDatabase(async () => {
        const { previousState } = await provisioner.findRow(id);
        const wasPaused = previousState === 'paused';
        await provisioner.change(id, 'restore', ['deleted'], {
          state: wasPaused ? 'paused' : 'provisioning',
          previousState: null,
          purgeAt: null,
        });
        if (!wasPaused) return start(id);

        await registry.refresh();
        return provisioner.find(id);
      }),

    /** Removes every deleted tenant whose time is up. This runs every hour, on every server */
    purgeDue: (): Promise<void> =>
      tenancy.runInControlDatabase(async () => {
        const now = new Date(Date.now());
        const due = await strapi.db.query(TENANT).findMany({
          where: { state: { $in: ['deleted', 'purging'] }, purgeAt: { $lte: now } },
        });
        for (const { tenantId } of due) await lifecycle.purge(tenantId);
      }),

    /**
     * Removes what the plugin created for a deleted tenant whose time is up: its files, its database
     * and its place in the list. This can't be undone.
     */
    purge: (id: string): Promise<void> =>
      tenancy.runInControlDatabase(async () => {
        const tenants = strapi.db.query(TENANT);
        const now = Date.now();
        // Only one server gets to do this. Restoring the tenant is not possible from here on.
        const { count } = await tenants.updateMany({
          where: {
            tenantId: id,
            state: { $in: ['deleted', 'purging'] },
            purgeAt: { $lte: new Date(now) },
          },
          data: { state: 'purging', purgeAt: new Date(now + PURGE_RETRY_MS) },
        });
        if (count === 0) return;

        const update = (data: object) => tenants.update({ where: { tenantId: id }, data });
        try {
          await registry.refresh();
          const tenant = registry.get(id)!;
          const { connection, hasDatabase, hasStorage } = await provisioner.findRow(id);

          if (hasStorage) {
            await storage.tearDown(tenant);
            await update({ hasStorage: false });
          }
          await tenancy.disconnect(tenant);
          if (hasDatabase && connection) {
            await databases.drop(decryptJson(strapi, connection));
            await update({ hasDatabase: false });
          }

          await strapi.db.transaction(async () => {
            for (const uid of [HOSTNAME, TICKET, JOB, TENANT]) {
              await strapi.db.query(uid).deleteMany({ where: { tenantId: id } });
            }
          });
          await registry.refresh();
          strapi.log.info(`[strapi-tenanted] Removed the tenant "${id}" for good`);
        } catch (error) {
          const { message } = error as Error;
          strapi.log.error(`[strapi-tenanted] Could not remove the tenant "${id}": ${message}`);
          await update({ error: message }).catch((updateError) => strapi.log.error(updateError));
        }
      }),
  };

  return lifecycle;
};

export default createLifecycle;
