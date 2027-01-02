import { createAdminSession, getConfigPath } from '../utils/admin-session';
import { RequestError } from '../utils/errors';
import { getPublicUrl } from '../utils/get-public-url';
import { getService } from '../utils/get-service';
import { logChange } from '../utils/log-change';

import type { Core } from '@strapi/strapi';
import type { Plugin } from '@strapi/types';
import type { Context } from 'koa';
import type { PluginConfig } from '../config';

type Action = (ctx: Context) => Promise<unknown>;

/**
 * The public address of a tenant. The protocol and port come from `url` in config/server, or else from
 * the request, which only works if the caller used a public address too.
 */
const getOrigin = (strapi: Core.Strapi, ctx: Context, hostname: string) => {
  const url = new URL(getPublicUrl(strapi) ?? `${ctx.protocol}://${ctx.host}`);
  url.hostname = hostname;
  return url.origin;
};

const answer =
  (action: Action): Action =>
  async (ctx) => {
    try {
      ctx.body = { data: await action(ctx) };
    } catch (error) {
      if (error instanceof RequestError) {
        const { status, message, field } = error;
        ctx.throw(status, message, { details: { field } });
      }
      throw error;
    }
  };

const tenants = ({ strapi }: { strapi: Core.Strapi }) => {
  const health = getService(strapi, 'health');
  const lifecycle = getService(strapi, 'lifecycle');
  const overrides = getService(strapi, 'overrides');
  const provisioner = getService(strapi, 'provisioner');
  const root = getService(strapi, 'root');
  const tenancy = getService(strapi, 'tenancy');

  const log = (ctx: Context, action: string, id: string) => {
    const { user, auth } = ctx.state;
    const who = user?.email ?? `The API token "${auth?.credentials?.name}"`;
    logChange(strapi, who, action, id);
  };

  const change = (name: 'pause' | 'resume' | 'delete' | 'restore') =>
    answer(async (ctx) => {
      const tenant = await lifecycle[name](ctx.params.id);
      log(ctx, name, tenant.id);
      return tenant;
    });

  const actions: Record<string, Action> = {
    async find(ctx) {
      await answer(() => provisioner.list())(ctx);
      const { keepDeletedForDays } = strapi.config.get<PluginConfig>('plugin::strapi-tenanted');
      // Someone who is about to delete one wants to know this
      ctx.body = { ...(ctx.body as object), meta: { keepDeletedForDays } };
    },

    /** For monitoring tools, which look at the status */
    health: answer(async (ctx) => {
      const result = await health.check();
      if (!result.isHealthy) ctx.status = 503;
      return result;
    }),

    /** The same for the admin panel, where a problem at a tenant doesn't mean that the request failed */
    findProblems: answer(async () => (await health.check()).problems),

    findPlugins: answer(async () => overrides.listPlugins()),

    findOne: answer((ctx) => provisioner.find(ctx.params.id)),

    create: answer(async (ctx) => {
      const { tenant, registrationToken } = await provisioner.create(ctx.request.body);
      log(ctx, 'create', tenant.id);
      ctx.status = 202;
      if (!registrationToken) return tenant;

      const admin = getConfigPath(strapi, 'admin.absoluteUrl');
      const origin = getOrigin(strapi, ctx, tenant.hostname);
      return {
        ...tenant,
        // Only sent this once. It works when the tenant is ready.
        registrationUrl: `${origin}${admin}/auth/register?registrationToken=${registrationToken}`,
      };
    }),

    retry: answer(async (ctx) => {
      const tenant = await provisioner.retry(ctx.params.id);
      log(ctx, 'retry', tenant.id);
      ctx.status = 202;
      return tenant;
    }),

    update: answer(async (ctx) => {
      const tenant = await provisioner.update(ctx.params.id, ctx.request.body);
      log(ctx, `change ${Object.keys(ctx.request.body as object).join(' and ')} of`, tenant.id);
      return tenant;
    }),

    pause: change('pause'),
    resume: change('resume'),
    delete: change('delete'),
    restore: change('restore'),

    /** On a control hostname: makes a link that signs the root user in to a tenant */
    open: answer(async (ctx) => {
      const tenant = await provisioner.find(ctx.params.id);
      if (tenant.status !== 'ready') throw new RequestError(409, `"${tenant.id}" is not ready`);

      const ticket = await root.createTicket(tenant.id, ctx.state.user);
      const server = getConfigPath(strapi, 'server.absoluteUrl');
      const origin = getOrigin(strapi, ctx, tenant.hostname);
      return { url: `${origin}${server}/strapi-tenanted/enter?ticket=${ticket}` };
    }),

    /** On a tenant's hostname: where that link goes */
    async enter(ctx) {
      const tenant = tenancy.current();
      const { ticket } = ctx.query;
      const rootUser =
        tenant && typeof ticket === 'string'
          ? await root.redeemTicket(ticket, tenant.id)
          : undefined;
      if (!tenant || !rootUser) {
        return ctx.throw(
          403,
          'This link has expired. Open the tenant again from the control panel'
        );
      }

      const user = await root.ensureSystemUser();
      await createAdminSession(strapi, ctx, user.id, root.describeSession(rootUser.userId));
      strapi.log.info(`[strapi-tenanted] ${rootUser.email} signed in to the tenant "${tenant.id}"`);

      ctx.set('Cache-Control', 'no-store');
      // The admin panel prefers a session it saved here earlier, which could be another user's
      ctx.set('Clear-Site-Data', '"storage"');
      ctx.redirect(getConfigPath(strapi, 'admin.absoluteUrl') || '/');
    },
  };

  return actions as unknown as Plugin.LoadedPlugin['controllers'][string];
};

export default tenants;
