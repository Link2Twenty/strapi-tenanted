import { AsyncLocalStorage } from 'node:async_hooks';

import type { Core } from '@strapi/strapi';
import type { Tenancy } from '../services/tenancy';

type Webhook = { id: string; events: string[]; isEnabled: boolean };
type Job = {
  event: string;
  info: unknown;
  /** Only with `deduplicateReleaseWebhooks`, for an entry that is published as part of a release */
  releaseId?: unknown;
};
/** Without a tenant, it is for the control database */
type TenantJob = Job & { tenantId?: string };
type Listener = (info: unknown) => Promise<void>;
type Runner = {
  queue: {
    enqueue(job: TenantJob): void;
    subscribe(worker: (job: TenantJob) => Promise<void>): void;
  };
  webhooksMap: Map<string, Webhook[]>;
  listeners: Map<string, Listener>;
  createListener(event: string): void;
  executeListener(job: Job): Promise<void>;
  add(webhook: Webhook): void;
  update(webhook: Webhook): void;
  remove(webhook: Webhook): void;
};
type Store = { allowedEvents: Map<string, string>; findWebhooks(): Promise<Webhook[]> };

/**
 * Strapi keeps all webhooks in one list in memory, so an entry published at one tenant would be sent
 * to the others. This reads the tenant's own webhooks from its database for each event instead. The
 * control database has its own as well.
 */
export const isolateWebhooks = (strapi: Core.Strapi, tenancy: Tenancy) => {
  const runner = strapi.get('webhookRunner') as unknown as Runner;
  const store = strapi.get('webhookStore') as unknown as Store;

  // Strapi calls these to keep the shared list up to date
  runner.add = () => {};
  runner.update = () => {};
  runner.remove = () => {};

  // An event can arrive while the transaction that caused it is still open. This runs a callback as
  // if it had been called from here, so it never uses that transaction.
  const runDetached = AsyncLocalStorage.snapshot();

  runner.queue.subscribe(({ tenantId, ...job }) => {
    const send = async () => {
      const webhooksMap = new Map([[job.event, await store.findWebhooks()]]);
      const tenantRunner: Runner = Object.create(runner, { webhooksMap: { value: webhooksMap } });
      await tenantRunner.executeListener(job);
    };
    return runDetached(() =>
      tenantId === undefined ? tenancy.runInControlDatabase(send) : tenancy.run(tenantId, send)
    );
  });

  // Strapi's own listeners know what to put in a job. These are kept here instead of in the event hub,
  // which only gets a listener for events in the shared list, and they add the tenant.
  const listeners = new Map<string, Listener>();
  const jobMaker: Runner = Object.create(runner, {
    listeners: { value: listeners },
    eventHub: { value: { on() {} } },
    queue: {
      value: {
        enqueue: (job: Job) => runner.queue.enqueue({ ...job, tenantId: tenancy.current()?.id }),
      },
    },
  });

  strapi.eventHub.subscribe(async (event, info) => {
    if (!tenancy.current() && !tenancy.isControl()) return;
    if (![...store.allowedEvents.values()].includes(event)) return;
    if (!listeners.has(event)) jobMaker.createListener(event);
    await listeners.get(event)!(info);
  });
};
