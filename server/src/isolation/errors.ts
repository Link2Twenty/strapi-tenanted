import { AsyncLocalStorage } from 'node:async_hooks';

import { untilAborted } from '../utils/until-aborted';

import type { Server } from 'node:http';
import type { Core } from '@strapi/strapi';
import type { Tenancy } from '../services/tenancy';

// Enough for nearly every request. The server can't take new ones in the meantime.
const MAX_WAIT_FOR_REQUESTS_MS = 10_000;
const MAX_SHUTDOWN_MS = 5_000;

const describe = (error: unknown) => (error instanceof Error ? error.stack : error);

/** Takes no new requests, and waits for the ones that are open */
const finishRequests = (server: Server) =>
  new Promise<void>((resolve) => {
    // Browsers and proxies keep a connection open for the next request, which will not be answered
    const timer = setInterval(() => server.closeIdleConnections(), 50);
    server.close(() => {
      clearInterval(timer);
      resolve();
    });
  });

/**
 * Deals with errors that nobody handled. Node.js would stop the process straight away, which cuts off
 * every tenant because of a mistake at one of them.
 *
 * - A rejected promise is only logged.
 * - After an error that was thrown in a callback, such as one of a timer, Node.js can't promise that
 *   everything still works. So this server does stop, but only after the requests that are open.
 *   Whatever runs it, such as Docker, has to start it again.
 *
 * @returns a function that goes back to what Node.js normally does
 */
export const handleErrors = (strapi: Core.Strapi, tenancy: Tenancy): (() => void) => {
  // Stopping has nothing to do with the request that the error comes from
  const runDetached = AsyncLocalStorage.snapshot();
  let isStopping = false;

  const attempt = (work: Promise<void>, ms: number) =>
    untilAborted(AbortSignal.timeout(ms), work).catch((error) =>
      strapi.log.error(`[strapi-tenanted] Did not stop properly: ${describe(error)}`)
    );

  const stop = async () => {
    process.exitCode = 1;
    await attempt(finishRequests(strapi.server.httpServer), MAX_WAIT_FOR_REQUESTS_MS);
    await attempt(strapi.destroy(), MAX_SHUTDOWN_MS);
    process.exit(1);
  };

  const onRejection = (error: unknown) => {
    strapi.log.error(`[strapi-tenanted] Nothing handled this error: ${describe(error)}`);
  };
  const onException = (error: unknown) => {
    strapi.log.error(
      `[strapi-tenanted] Nothing caught this error, so this server stops when it has finished the requests that are open: ${describe(error)}`
    );
    // This closes the server before it returns. Someone who gets the answer below can't connect any more
    // then. Otherwise a new connection could still be accepted, and be cut off a moment later.
    if (!isStopping) {
      isStopping = true;
      void runDetached(stop);
    }
    // Whatever was going to answer this one is gone
    tenancy.abandonRequest();
  };

  process.on('unhandledRejection', onRejection);
  process.on('uncaughtException', onException);
  return () => {
    process.off('unhandledRejection', onRejection);
    process.off('uncaughtException', onException);
  };
};
