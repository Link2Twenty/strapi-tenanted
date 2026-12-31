import { overrideConfig } from '../utils/override-config';

import type { Core } from '@strapi/strapi';
import type { Context } from 'koa';
import type { Tenancy } from '../services/tenancy';

type RateLimit = {
  /** Called on the settings, with what Strapi added to them */
  keyGenerator?: (this: { prefixKey?: string }, ctx: Context) => unknown;
};

const RATE_LIMITS = ['admin.rateLimit', 'plugin::users-permissions.ratelimit'];
// Strapi reads this one along with the rest of the plugin's settings
const EMAIL_SETTINGS = 'plugin::email';

/**
 * Counts attempts to sign in, and to get a new password, for each tenant. Strapi has one list for the
 * whole process, by IP address and sometimes email, so attempts at one tenant would lock people out of
 * the others. It reads these settings for each attempt.
 */
export const isolateRateLimits = (strapi: Core.Strapi, tenancy: Tenancy) =>
  overrideConfig(strapi, (name, value) => {
    const tenant = tenancy.current();
    if (!tenant) return value;

    const separate = (limit: RateLimit | undefined): RateLimit => ({
      ...limit,
      async keyGenerator(ctx) {
        const key = limit?.keyGenerator
          ? await limit.keyGenerator.call(this, ctx)
          : // What Strapi's rate limiter uses when there is no function
            `${this.prefixKey}|${ctx.state.user?.id ?? ctx.request.ip}`;
        // By uid, because a new tenant can get the id of one that was removed
        return `${tenant.uid}|${key}`;
      },
    });

    if (RATE_LIMITS.includes(name)) return separate(value as RateLimit | undefined);
    if (name === EMAIL_SETTINGS) {
      const settings = value as { ratelimit?: RateLimit } | undefined;
      return { ...settings, ratelimit: separate(settings?.ratelimit) };
    }
    return value;
  });
