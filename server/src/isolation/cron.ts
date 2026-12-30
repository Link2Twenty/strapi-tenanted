import { getService } from '../utils/get-service';

import type { Core } from '@strapi/strapi';
import type { Tenancy } from '../services/tenancy';

type Tasks = Parameters<Core.Strapi['cron']['add']>[0];
type Task = (context: unknown, date: Date) => unknown;
type Job = {
  task: Task;
  options: unknown;
  /** For how many tenants to run the job at the same time, on each server. One by default */
  tenantsAtOnce?: number;
};

/**
 * Jobs that are added at startup run for every tenant. A job added while working for a tenant, such as
 * one that publishes an entry later, belongs to that tenant only.
 */
export const isolateCron = (strapi: Core.Strapi, tenancy: Tenancy) => {
  const { cron } = strapi;
  const registry = getService(strapi, 'registry');
  const jobs = getService(strapi, 'jobs');
  const add = cron.add.bind(cron);
  const remove = cron.remove.bind(cron);
  const timesAdded = new Map<string, number>();

  // Tenants have the same IDs in their databases, so jobs named after an ID would clash
  const scopeName = (name: string) => {
    const tenant = tenancy.currentInScope();
    return tenant ? `${tenant.id}:${name}` : name;
  };

  /** Names a job the same on every server, also if there are several with the same name or schedule */
  const identify = (name: string) => {
    const times = (timesAdded.get(name) ?? 0) + 1;
    timesAdded.set(name, times);
    return times === 1 ? name : `${name} (${times})`;
  };

  const scopeTask = (name: string, task: Task, tenantsAtOnce = 1): Task => {
    const tenant = tenancy.currentInScope();
    if (!tenant) {
      const id = identify(name);
      return (context, date = new Date()) =>
        jobs.runForEachTenant(id, date, tenantsAtOnce, () => task(context, date));
    }
    return (context, date) => {
      const now = registry.get(tenant.id);
      // Paused or deleted since, or even removed and followed by another tenant with the same id
      if (now?.uid !== tenant.uid || now.state !== 'ready') return undefined;
      return tenancy.run(tenant.id, () => task(context, date));
    };
  };

  cron.add = (tasks) => {
    const scoped = Object.entries(tasks).map(([key, value]) => {
      // The key is the schedule, not a name
      if (typeof value === 'function') return [key, scopeTask(key, (value as Task).bind(tasks))];
      const job = value as unknown as Job;
      return [
        scopeName(key),
        { ...job, task: scopeTask(key, job.task.bind(job), job.tenantsAtOnce) },
      ];
    });
    add(Object.fromEntries(scoped) as Tasks);
    return cron;
  };

  cron.remove = (name) => {
    // Strapi removes every job with that name, so counting starts again
    if (!tenancy.currentInScope()) timesAdded.delete(name);
    remove(scopeName(name));
    return cron;
  };
};
