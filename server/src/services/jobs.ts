import { getService } from '../utils/get-service';
import { isDuplicate } from '../utils/is-duplicate';

import type { Core } from '@strapi/strapi';
import type { Tenant } from './registry';

const JOB = 'plugin::strapi-tenanted.job';

// If a server stops halfway, others wait this long before they run the job again
const LOCK_MS = 60_000;
const RENEW_LOCK_MS = 20_000;

/**
 * Runs scheduled jobs for every tenant. All servers have the same schedule, so they agree in the control
 * database on who runs a job for which tenant. That also shares the work out between them.
 */
const createJobs = ({ strapi }: { strapi: Core.Strapi }) => {
  const registry = getService(strapi, 'registry');
  const tenancy = getService(strapi, 'tenancy');
  let isStopping = false;

  // Numbers instead of dates, because databases differ in how they round and convert those
  const jobs = () => strapi.db.query(JOB);

  /**
   * Returns whether this server gets to run a job for a tenant.
   *
   * @param plannedAt - when the schedule says that it runs. Without one, someone asked for it just now
   */
  const claim = (
    tenantId: string,
    name: string,
    plannedAt: number | undefined,
    lockedUntil: number
  ): Promise<boolean> =>
    tenancy.runInControlDatabase(async () => {
      const now = Date.now();
      const data = { firedAt: plannedAt ?? now, lockedUntil };
      const { count } = await jobs().updateMany({
        where: {
          tenantId,
          name,
          // Not while the previous run is still going
          lockedUntil: { $lte: now },
          // Not if another server was first
          ...(plannedAt !== undefined && { firedAt: { $lt: plannedAt } }),
        },
        data,
      });
      if (count > 0) return true;
      if (await jobs().findOne({ where: { tenantId, name } })) return false;

      try {
        await jobs().create({ data: { tenantId, name, ...data } });
        return true;
      } catch (error) {
        if (isDuplicate(error)) return false;
        throw error;
      }
    });

  const runFor = async (
    { id, uid }: Tenant,
    name: string,
    plannedAt: number | undefined,
    task: () => unknown
  ) => {
    // It can have been a while since the list was read
    const tenant = registry.get(id);
    if (tenant?.uid !== uid || tenant.state !== 'ready') return;
    let lockedUntil = Date.now() + LOCK_MS;
    if (!(await claim(id, name, plannedAt, lockedUntil))) return;

    const logError = (error: unknown) => {
      strapi.log.error(`Cron job "${name}" failed`, error);
    };
    const setLock = async (until: number) => {
      const { count } = await tenancy.runInControlDatabase(() =>
        jobs().updateMany({
          // If this server was stuck for too long, it's another one's by now
          where: { tenantId: id, name, lockedUntil },
          data: { lockedUntil: until },
        })
      );
      if (count > 0) lockedUntil = until;
    };
    let renewal = Promise.resolve();
    const timer = setInterval(() => {
      renewal = setLock(Date.now() + LOCK_MS).catch(logError);
    }, RENEW_LOCK_MS);
    // It must not keep a server from stopping
    timer.unref();
    try {
      await tenancy.run(id, async () => {
        try {
          await task();
        } catch (error) {
          logError(error);
        }
      });
    } finally {
      clearInterval(timer);
      await renewal;
      await setLock(0);
    }
  };

  return {
    /**
     * Runs a job for each tenant that is ready. If it fails for one, the others still run.
     *
     * @param date - when the schedule says that the job starts, which is the same on every server
     * @param atOnce - for how many tenants at the same time
     */
    async runForEachTenant(
      name: string,
      date: Date,
      atOnce: number,
      task: () => unknown
    ): Promise<void> {
      // A schedule only has whole seconds. Anything else is from the clock.
      const plannedAt = date.getTime() % 1000 === 0 ? date.getTime() : undefined;

      await registry.refresh();
      const queue = tenancy.listReady();
      const work = async () => {
        for (let tenant = queue.shift(); tenant && !isStopping; tenant = queue.shift()) {
          try {
            await runFor(tenant, name, plannedAt, task);
          } catch (error) {
            strapi.log.error(`Could not run the cron job "${name}" for "${tenant.id}"`, error);
          }
        }
      };
      await Promise.all(Array.from({ length: atOnce }, work));
    },

    /** Doesn't start anything for the tenants that are still waiting. Another server can do those */
    stop(): void {
      isStopping = true;
    },
  };
};

export default createJobs;
