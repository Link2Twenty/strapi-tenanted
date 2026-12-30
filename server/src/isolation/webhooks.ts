import { AsyncLocalStorage } from 'node:async_hooks';

import type { Core } from '@strapi/strapi';
import type { Tenancy } from '../services/tenancy';

type Webhook = { id: string; events: string[]; isEnabled: boolean };
type Job = { event: string; info: unknown };
type Runner = {
  queue: {
    enqueue(job: Job & { tenantId: string }): void;
    subscribe(worker: (job: Job & { tenantId: string }) => Promise<void>): void;
  };
  webhooksMap: Map<string, Webhook[]>;
  executeListener(job: Job): Promise<void>;
  add(webhook: Webhook): void;
  update(webhook: Webhook): void;
  remove(webhook: Webhook): void;
};
type Store = { allowedEvents: Map<string, string>; findWebhooks(): Promise<Webhook[]> };

/**
 * Strapi keeps all webhooks in one list in memory, so an entry published at one tenant would be sent
 * to the others. This reads the tenant's own webhooks from its database for each event instead.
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

  runner.queue.subscribe(({ tenantId, event, info }) =>
    runDetached(() =>
      tenancy.run(tenantId, async () => {
        const webhooksMap = new Map([[event, await store.findWebhooks()]]);
        const tenantRunner: Runner = Object.create(runner, { webhooksMap: { value: webhooksMap } });
        await tenantRunner.executeListener({ event, info });
      })
    )
  );

  strapi.eventHub.subscribe(async (event, info) => {
    const tenant = tenancy.current();
    if (!tenant || ![...store.allowedEvents.values()].includes(event)) return;
    runner.queue.enqueue({ tenantId: tenant.id, event, info });
  });
};
