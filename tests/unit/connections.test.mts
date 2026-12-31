import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

import { root } from '../../scripts/lib/playground.mts';
import { importSource } from '../helpers/import-source.mts';
import type { ConnectionLimiter } from '../../server/src/utils/connection-limiter.ts';

const { createConnectionLimiter } = await importSource<
  typeof import('../../server/src/utils/connection-limiter.ts')
>('server/src/utils/connection-limiter.ts');

// The same pool as Strapi's database connections have
const requireFromRoot = createRequire(path.join(root, 'package.json'));
const { Pool } = createRequire(requireFromRoot.resolve('knex'))('tarn');

describe('Database connections', () => {
  const pools: any[] = [];
  let open: number;
  let mostOpen: number;

  const createTenant = (
    limiter: ConnectionLimiter,
    { max = 5, connect = async () => ({}) } = {}
  ) => {
    const member = limiter.join();
    const client: any = {
      async acquireRawConnection() {
        open += 1;
        mostOpen = Math.max(mostOpen, open);
        try {
          return await connect();
        } catch (error) {
          open -= 1;
          throw error;
        }
      },
      async destroyRawConnection() {
        open -= 1;
      },
    };
    client.pool = new Pool({
      min: 0,
      max,
      acquireTimeoutMillis: 2000,
      propagateCreateError: true,
      create: () => client.acquireRawConnection(),
      validate: (connection: object) => member.mayKeep(connection),
      destroy: (connection: object) => client.destroyRawConnection(connection),
    });
    member.attach(client);
    pools.push(client.pool);

    return async (ms = 5) => {
      const connection = await client.pool.acquire().promise;
      await sleep(ms);
      client.pool.release(connection);
    };
  };

  const start = (...args: Parameters<typeof createConnectionLimiter>) => {
    open = 0;
    mostOpen = 0;
    return createConnectionLimiter(...args);
  };

  afterEach(async () => {
    await Promise.all(pools.splice(0).map((pool) => pool.destroy()));
  });

  it('never has more open than allowed, and everyone gets one in the end', async () => {
    const limiter = start(10);
    const tenants = Array.from({ length: 30 }, () => createTenant(limiter));

    await Promise.all(tenants.flatMap((query) => Array.from({ length: 5 }, () => query())));
    assert.equal(mostOpen, 10);
  });

  it('takes one that nobody uses from another tenant', async () => {
    const limiter = start(3);
    const [first, second] = [createTenant(limiter), createTenant(limiter)];

    await Promise.all([first(), first(), first()]);
    assert.equal(open, 3);
    const started = Date.now();
    await second();
    assert.ok(Date.now() - started < 500, 'Waited for the idle timeout');
  });

  it('does not let busy tenants keep them all', async () => {
    const limiter = start(4);
    const [busy, quiet] = [createTenant(limiter), createTenant(limiter)];
    let isDone = false;
    const work = Array.from({ length: 20 }, async () => {
      while (!isDone) await busy(2);
    });

    await sleep(20);
    const started = Date.now();
    await quiet();
    const waited = Date.now() - started;
    isDone = true;
    await Promise.all(work);
    assert.ok(waited < 500, `Waited for ${waited} ms`);
  });

  it('leaves connections open when there are enough', async () => {
    let opened = 0;
    const query = createTenant(start(5), { connect: async () => ({ id: (opened += 1) }) });
    for (let count = 0; count < 5; count += 1) await query(0);
    assert.equal(opened, 1);
  });

  it('frees the place of a connection that could not be opened', async () => {
    let warnings = 0;
    const limiter = start(1, () => (warnings += 1));
    const broken = createTenant(limiter, {
      connect: async () => {
        throw new Error('Access denied');
      },
    });
    const working = createTenant(limiter);

    const failed = assert.rejects(broken(), /Access denied/);
    await Promise.all([failed, working()]);
    await assert.rejects(broken(), /Access denied/);
    await working();
    assert.ok(warnings > 0, 'Nobody can tell why it is slow');
  });
});
