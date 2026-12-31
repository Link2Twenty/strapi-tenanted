import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { describe, it } from 'node:test';

import { createApp } from '../helpers/app.mts';
import type { ServerResponse } from 'node:http';

describe('An error that nobody caught', () => {
  it('closes the server before it answers, so nobody can connect in between', async (t) => {
    const others = process.listeners('uncaughtException');
    const app = await createApp();
    const steps: unknown[] = [];
    const stopped = new Promise((resolve) => t.mock.method(process, 'exit', resolve));
    app.strapi.destroy = async () => {};
    Object.assign(app.strapi.server.httpServer, {
      closeIdleConnections() {},
      close(callback: () => any) {
        steps.push('close');
        callback();
      },
    });

    const response = Object.assign(new EventEmitter(), {
      writeHead: (status: number) => {
        steps.push(`answer with a ${status}`);
        return response;
      },
      end() {},
    });
    const [onException] = process
      .listeners('uncaughtException')
      .filter((listener) => !others.includes(listener)) as ((error: Error) => void)[];
    try {
      app.tenancy.runRequest(
        app.registry.get('acme'),
        response as unknown as ServerResponse,
        () => {
          onException(new Error('A mistake in a callback'));
          onException(new Error('Another one'));
        }
      );
      assert.equal(await stopped, 1);
    } finally {
      process.exitCode = undefined;
      await app.stop();
    }

    // The second error can come from another request, so that gets an answer as well
    assert.deepEqual(steps, ['close', 'answer with a 500', 'answer with a 500']);
  });
});
