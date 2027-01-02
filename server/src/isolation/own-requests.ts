import diagnostics from 'node:diagnostics_channel';

import { createOwnKey, HOST_HEADER, ID_HEADER, KEY_HEADER } from './requests';

import type { ClientRequest } from 'node:http';
import type { Core } from '@strapi/strapi';
import type { Tenancy } from '../services/tenancy';

/** A request of `fetch`, as undici announces it */
type FetchRequest = {
  origin: string | URL;
  headers: string | string[];
  addHeader(name: string, value: string): void;
};

// Since Node.js 22.12. Before that, only `fetch` announces its requests in time
const HTTP_CHANNEL = 'http.client.request.created';
const FETCH_CHANNEL = 'undici:request:create';

// 0.0.0.0 is what `host` in config/server often is, and it also works as an address
// Node.js leaves the brackets out where a URL has them
const LOCAL_HOSTNAMES = ['localhost', '127.0.0.1', '[::1]', '::1', '0.0.0.0', '[::]', '::'];

/**
 * Some code calls the Strapi that it runs in, such as a plugin that downloads an image to look at it. It
 * uses the address of the server, which belongs to no tenant. So this names the tenant that the code
 * works for in the request, the way that other servers in the network do.
 *
 * Node.js announces each request just before it sends it. It isn't enough to know who opened the
 * connection, because the requests of several tenants can share one.
 *
 * @returns a function that stops this
 */
export const nameTenantInOwnRequests = (strapi: Core.Strapi, tenancy: Tenancy): (() => void) => {
  const isOwnHostname = (hostname: string): boolean =>
    LOCAL_HOSTNAMES.includes(hostname) || hostname === strapi.config.get('server.host');

  const isOwnAddress = (origin: string): boolean => {
    const address = strapi.server.httpServer.address();
    if (!address || typeof address === 'string' || !URL.canParse(origin)) return false;

    const { protocol, hostname, port } = new URL(origin);
    return protocol === 'http:' && Number(port || 80) === address.port && isOwnHostname(hostname);
  };

  const addHeaders = (origin: string, add: (name: string, value: string) => void) => {
    const id = tenancy.currentId();
    if (id === undefined || !isOwnAddress(origin)) return;
    add(ID_HEADER, id);
    add(KEY_HEADER, createOwnKey(id));
  };

  const onHttpRequest = (message: unknown) => {
    const { request } = message as { request: ClientRequest };
    // Someone who gives all headers as a list has them sent as they are
    if (request.headersSent) return;
    // The Host header can say something else than where the request goes, and the key must not get out
    if (!isOwnHostname(request.host)) return;
    if (request.hasHeader(ID_HEADER) || request.hasHeader(HOST_HEADER)) return;
    addHeaders(`${request.protocol}//${request.getHeader('host')}`, (name, value) =>
      request.setHeader(name, value)
    );
  };
  const onFetchRequest = (message: unknown) => {
    const { request } = message as { request: FetchRequest };
    if (String(request.headers).toLowerCase().includes(ID_HEADER)) return;
    addHeaders(String(request.origin), (name, value) => request.addHeader(name, value));
  };

  diagnostics.subscribe(HTTP_CHANNEL, onHttpRequest);
  diagnostics.subscribe(FETCH_CHANNEL, onFetchRequest);
  return () => {
    diagnostics.unsubscribe(HTTP_CHANNEL, onHttpRequest);
    diagnostics.unsubscribe(FETCH_CHANNEL, onFetchRequest);
  };
};
