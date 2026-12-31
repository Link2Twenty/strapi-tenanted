import { AsyncLocalStorage } from 'node:async_hooks';
import diagnostics from 'node:diagnostics_channel';

import { isPrivateAddress } from '../utils/is-private-address';
import { normalizeHostname } from '../utils/validation';

import type { Socket } from 'node:net';
import type { Core } from '@strapi/strapi';
import type { PluginConfig } from '../config';
import type { Tenancy } from '../services/tenancy';

type Method = (...args: unknown[]) => unknown;
type Runner = { config?: object; run: Method };
type Controllers = {
  keys(): string[];
  extend(uid: string, change: (current: Record<string, Method>) => Record<string, Method>): unknown;
};
/** A request of `fetch`, as undici announces it */
type FetchRequest = { origin: string | URL };

const CREATE_CHANNEL = 'undici:request:create';
// Just before the first byte, when it is certain which address it goes to
const SEND_CHANNEL = 'undici:client:sendHeaders';

const SIGN_IN_CONTROLLER = 'plugin::users-permissions.auth';
const SIGN_IN_METHODS = ['connect', 'callback'];

// All that `fetch` says when it can't connect
const FETCH_FAILED = 'fetch failed';
// The same for a private address as for one that doesn't exist. Someone at a tenant could otherwise try
// names, and find out what is in the network
const UNREACHABLE =
  "Strapi can't reach this address. Check that it is right, and that it is on the public internet";

// Set while Strapi sends a request to an address that someone at a tenant chose
const limited = new AsyncLocalStorage<string>();

/**
 * Marks the requests that Strapi sends to an address from a tenant's admin: webhooks, files from a URL
 * and sign-in providers. The app's own requests are not, because its author chose where those go.
 */
export const limitRequests = (strapi: Core.Strapi, tenancy: Tenancy) => {
  const limit = <T>(callback: () => T): T => {
    const id = tenancy.current()?.id;
    return id === undefined ? callback() : limited.run(id, callback);
  };
  // Strapi can send the first two through a proxy. That one then decides, and is often private itself
  const hasProxy = ['server.proxy.fetch', 'server.proxy.global'].some((name) =>
    strapi.config.get(name)
  );

  const runner = strapi.get('webhookRunner') as unknown as Runner;
  const { run } = runner;
  runner.run = async function runLimited(this: Runner, ...args) {
    if (!tenancy.current()) return run.apply(this, args);
    // The shared headers can have a secret in them, for a server that the tenant doesn't choose
    const config = { ...this.config, defaultHeaders: {} };
    const own = Object.create(this, { config: { value: config } });
    const send = () => run.apply(own, args);
    const result = (await (hasProxy ? send() : limit(send))) as { message?: string };
    return result.message === FETCH_FAILED ? { ...result, message: UNREACHABLE } : result;
  };

  const files = strapi.service('plugin::upload.file') as unknown as Record<string, Method>;
  const download = files?.fetchUrlToInputFile;
  if (!download) throw new Error("strapi-tenanted can't find how Strapi downloads files");
  files.fetchUrlToInputFile = async (...args) => {
    const fetchFile = () => download(...args);
    try {
      return await (hasProxy ? fetchFile() : limit(fetchFile));
    } catch (error) {
      if (!tenancy.current() || (error as Error).message !== FETCH_FAILED) throw error;
      throw new Error(UNREACHABLE, { cause: error });
    }
  };

  const controllers = strapi.get('controllers') as unknown as Controllers;
  if (!controllers.keys().includes(SIGN_IN_CONTROLLER)) return;
  // Now, because Strapi takes the methods out of it when it makes the routes
  controllers.extend(SIGN_IN_CONTROLLER, (controller) => {
    for (const name of SIGN_IN_METHODS) {
      const method = controller[name];
      if (!method) throw new Error(`strapi-tenanted can't find "${name}" in ${SIGN_IN_CONTROLLER}`);
      controller[name] = (...args) => limit(() => method.apply(controller, args));
    }
    return controller;
  });
};

/**
 * Stops the requests above if they go to a private address. A tenant's admin could otherwise use the
 * server to reach what is only meant for the network it is in, such as the credentials of a cloud.
 *
 * It looks at the connection that each request really uses. An address can redirect to another one, and
 * a hostname can point somewhere else a moment after it was checked.
 *
 * @returns a function that ends this
 */
export const refusePrivateAddresses = (strapi: Core.Strapi): (() => void) => {
  const { allowedPrivateHosts } = strapi.config.get<PluginConfig>('plugin::strapi-tenanted');
  const allowed = new Set(allowedPrivateHosts.map(normalizeHostname));
  const tenants = new WeakMap<FetchRequest, string>();

  const onCreate = (message: unknown) => {
    const { request } = message as { request: FetchRequest };
    const tenant = limited.getStore();
    if (tenant !== undefined) tenants.set(request, tenant);
  };
  const onSend = (message: unknown) => {
    const { request, socket } = message as { request: FetchRequest; socket: Socket };
    const tenant = tenants.get(request);
    if (tenant === undefined || !isPrivateAddress(socket.remoteAddress)) return;

    const { hostname } = new URL(String(request.origin));
    if (allowed.has(normalizeHostname(hostname))) return;
    strapi.log.warn(
      `[strapi-tenanted] Refused a request that the tenant "${tenant}" asked for, because "${hostname}" is a private address. "allowedPrivateHosts" in the plugin's config can allow it`
    );
    socket.destroy(new Error(`"${hostname}" is a private address`));
  };

  diagnostics.subscribe(CREATE_CHANNEL, onCreate);
  diagnostics.subscribe(SEND_CHANNEL, onSend);
  return () => {
    diagnostics.unsubscribe(CREATE_CHANNEL, onCreate);
    diagnostics.unsubscribe(SEND_CHANNEL, onSend);
  };
};
