import { ALWAYS_ON } from '../utils/always-on';
import { startsEarlier } from '../utils/starts-earlier';

import type { Core } from '@strapi/strapi';
import type { PluginConfig } from '../config';
import type { Tenancy } from '../services/tenancy';

type Hook = () => unknown;
type Hooks = { onCommit(hook: Hook): void; onRollback(hook: Hook): void };
type Transaction = (callback?: (params: Hooks) => unknown) => unknown;
type Service = Record<string, (...args: unknown[]) => unknown>;

/** What Strapi starts without waiting for it, so it can still be going after the answer was sent */
export const STRAPI_BACKGROUND_WORK: Record<string, string[]> = {
  'admin::auth': ['forgotPassword'],
  'admin::metrics': ['sendDidInviteUser'],
  'admin::user': ['getLanguagesInUse'],
  'plugin::upload.aiMetadata': ['processExistingFiles'],
  'plugin::i18n.ai-localizations': ['generateDocumentLocalizations'],
  'plugin::i18n.metrics': ['sendDidUpdateI18nLocalesEvent'],
  // Only with a license
  'plugin::content-releases.release-action': ['deletePlannedActions'],
};

// Strapi answers a failed login first, and looks up whose it was for the audit log in the meantime
const LATE_EVENTS = ['admin.auth.error'];

/** Otherwise nothing would happen, or only for a part of the plugin */
const assertPlugin = (strapi: Core.Strapi, name: string) => {
  const refuse = (reason: string) => {
    throw new Error(`strapi-tenanted can't allow "plugin::${name}" in "backgroundWork". ${reason}`);
  };
  if (!Object.hasOwn(strapi.plugins, name)) refuse('This app has no such plugin on its server');
  if (ALWAYS_ON.includes(name)) refuse('List the methods of its services instead');
  if (startsEarlier(strapi, name)) {
    refuse('It starts before strapi-tenanted. Put strapi-tenanted first in config/plugins');
  }
};

/**
 * Lets Strapi finish what it started for a tenant. The app's own code has to ask for that with `bind`,
 * because only its author knows whether it works for one tenant. For a plugin, whoever sets it up can say
 * so with `backgroundWork`.
 */
export const isolateBackgroundWork = (strapi: Core.Strapi, tenancy: Tenancy) => {
  const { db, eventHub } = strapi;

  // Stopping halfway through a transaction would undo it. Strapi doesn't wait for its hooks either.
  const transaction = db.transaction.bind(db) as unknown as Transaction;
  const prolongHooks = ({ onCommit, onRollback, ...params }: Hooks) => ({
    ...params,
    onCommit: (hook: Hook) => onCommit(tenancy.prolong(hook)),
    onRollback: (hook: Hook) => onRollback(tenancy.prolong(hook)),
  });
  db.transaction = ((callback) =>
    callback
      ? tenancy.prolong(() => transaction((params) => callback(prolongHooks(params))))()
      : transaction()) as Transaction as unknown as typeof db.transaction;

  // Such as webhooks and audit logs
  const emit = eventHub.emit.bind(eventHub);
  eventHub.emit = (...args) =>
    LATE_EVENTS.includes(args[0])
      ? tenancy.reopen(() => emit(...args))
      : tenancy.prolong(() => emit(...args))();

  const findService = (uid: string) =>
    strapi.service(uid as 'admin::auth') as unknown as Service | undefined;

  for (const [uid, methods] of Object.entries(STRAPI_BACKGROUND_WORK)) {
    const service = findService(uid);
    if (!service) continue;
    for (const name of methods) {
      if (typeof service[name] !== 'function') {
        strapi.log.warn(
          `[strapi-tenanted] This version of Strapi has no "${name}" in ${uid}, so the plugin needs an update`
        );
        continue;
      }
      const method = service[name].bind(service);
      service[name] = (...args) => tenancy.prolong(() => method(...args))();
    }
  }

  const { backgroundWork } = strapi.config.get<PluginConfig>('plugin::strapi-tenanted');
  for (const [uid, methods] of Object.entries(backgroundWork)) {
    // The whole plugin, which is up to plugins.ts
    if (methods === true) {
      assertPlugin(strapi, uid.replace('plugin::', ''));
      continue;
    }
    const service = findService(uid);
    for (const name of methods) {
      if (typeof service?.[name] !== 'function') {
        throw new Error(
          `strapi-tenanted can't find "${name}" in "${uid}" from "backgroundWork" in this app`
        );
      }
      const method = service[name].bind(service);
      // The request can be over by the time that a plugin gets to this
      service[name] = (...args) => tenancy.reopen(() => method(...args));
    }
  }
};
