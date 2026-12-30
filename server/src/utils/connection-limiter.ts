type Connection = object;

type Pool = {
  numFree(): number;
  numUsed(): number;
  idleTimeoutMillis: number;
  /** Closes the connections that have been idle for longer than `idleTimeoutMillis` */
  check(): void;
  on(event: 'release', listener: () => void): void;
};

/** The parts of a knex client that open and close connections */
export type LimitedClient = {
  pool: Pool;
  acquireRawConnection(): Promise<Connection>;
  destroyRawConnection(connection: Connection): unknown;
};

type Member = { pool?: Pool; open: number; used: WeakSet<Connection> };

/**
 * Limits how many connections all tenants have open together. Each tenant has its own pool, and those
 * don't know about each other, so together they could ask for more than the database server allows. It
 * then refuses everyone. With this, they wait for each other instead.
 */
export const createConnectionLimiter = (limit: number, onFull: () => void = () => {}) => {
  const members = new Set<Member>();
  const queue: { member: Member; start: () => void }[] = [];
  let open = 0;

  const startNext = () => {
    while (open < limit && queue.length > 0) {
      // Whoever has the fewest connections goes first
      const next = queue.reduce((first, other) =>
        other.member.open < first.member.open ? other : first
      );
      queue.splice(queue.indexOf(next), 1);
      open += 1;
      next.member.open += 1;
      members.add(next.member);
      next.start();
    }
  };

  /** Closes connections that nobody is using, if someone else is waiting for one */
  const closeIdle = () => {
    if (queue.length === 0) return;
    const [idle] = [...members]
      .flatMap(({ pool }) => (pool && pool.numFree() > 0 ? [pool] : []))
      .sort((a, b) => a.numUsed() - b.numUsed());
    if (!idle) return;

    const { idleTimeoutMillis } = idle;
    idle.idleTimeoutMillis = 0;
    idle.check();
    idle.idleTimeoutMillis = idleTimeoutMillis;
  };

  return {
    /** Adds a tenant. Use `mayKeep` to validate connections in its pool, and then `attach` its client */
    join() {
      const member: Member = { open: 0, used: new WeakSet() };

      const leave = () => {
        open -= 1;
        member.open -= 1;
        if (member.open === 0) members.delete(member);
        startNext();
      };

      return {
        /**
         * Whether the tenant can use a connection once more. Otherwise a busy tenant would never give
         * one back while others wait.
         */
        mayKeep(connection: Connection): boolean {
          // It was only just opened
          if (!member.used.has(connection)) {
            member.used.add(connection);
            return true;
          }
          return !queue.some(
            ({ member: other }) =>
              other !== member && (other.open === 0 || member.open - other.open >= 2)
          );
        },

        attach(client: LimitedClient): void {
          const acquire = client.acquireRawConnection.bind(client);
          const destroy = client.destroyRawConnection.bind(client);
          member.pool = client.pool;

          client.acquireRawConnection = async () => {
            await new Promise<void>((start) => {
              queue.push({ member, start });
              startNext();
              if (queue.length > 0) onFull();
              closeIdle();
            });
            try {
              return await acquire();
            } catch (error) {
              leave();
              throw error;
            }
          };
          client.destroyRawConnection = async (connection) => {
            try {
              return await destroy(connection);
            } finally {
              leave();
            }
          };
          // The pool says this just before the connection is free
          client.pool.on('release', () => {
            if (queue.length > 0) setImmediate(closeIdle);
          });
        },
      };
    },
  };
};

export type ConnectionLimiter = ReturnType<typeof createConnectionLimiter>;
