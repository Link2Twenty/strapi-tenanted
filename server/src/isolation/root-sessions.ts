import type { Core } from '@strapi/strapi';
import type { Services } from '../services';
import type { Tenancy } from '../services/tenancy';

type SessionManager = ReturnType<Core.Strapi['sessionManager']>;

/**
 * Checks with each request of a root user at a tenant whether they may still be there. Strapi only looks
 * at the account that they use in that tenant, and it is the same one for every root user.
 */
export const guardRootSessions = (
  strapi: Core.Strapi,
  tenancy: Tenancy,
  root: Services['root']
) => {
  const { sessionManager } = strapi;

  const guard = (manager: SessionManager): SessionManager =>
    Object.create(manager, {
      isSessionActive: {
        value: async (sessionId: string) =>
          (await manager.isSessionActive(sessionId)) && root.maySessionGoOn(sessionId),
      },
      // The admin panel asks for a new one every half an hour, and each time it is opened
      generateAccessToken: {
        value: async (refreshToken: string) => {
          const session = await manager.validateRefreshToken(refreshToken);
          return session.isValid && !(await root.maySessionGoOn(session.sessionId))
            ? { error: 'invalid_refresh_token' }
            : manager.generateAccessToken(refreshToken);
        },
      },
    });

  Object.defineProperty(strapi, 'sessionManager', {
    configurable: true,
    value: new Proxy(sessionManager, {
      apply(target, _this, [origin]: [string]) {
        const manager = target(origin);
        return origin === 'admin' && tenancy.current() ? guard(manager) : manager;
      },
    }),
  });
};
