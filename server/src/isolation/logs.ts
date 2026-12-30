import type { Core } from '@strapi/strapi';
import type { Tenancy } from '../services/tenancy';

type Entry = { message?: unknown };

/** Starts each line in the log with the tenant that it is about, and adds a `tenant` field for tools */
export const labelLogs = (strapi: Core.Strapi, tenancy: Tenancy) => {
  const { log } = strapi;
  const write = log.write.bind(log) as (entry: Entry, ...rest: unknown[]) => boolean;

  log.write = ((entry: Entry, ...rest: unknown[]) => {
    const tenant = tenancy.current();
    if (!tenant) return write(entry, ...rest);

    const { message } = entry;
    // Not on the entry itself, which can be an error that someone goes on to use. What is made from it
    // still counts as an error, and so keeps its stack.
    const labelled = Object.assign(Object.create(entry), { tenant: tenant.id }, entry);
    Object.defineProperty(labelled, 'message', {
      value: typeof message === 'string' ? `[${tenant.id}] ${message}` : message,
      enumerable: true,
      writable: true,
    });
    return write(labelled, ...rest);
  }) as typeof log.write;
};
