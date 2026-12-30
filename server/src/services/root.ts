import crypto from 'node:crypto';

import { getService } from '../utils/get-service';

import type { Core } from '@strapi/strapi';
import type { PluginConfig } from '../config';

type AdminUser = { id: number | string };
type UserService = { create(attributes: Record<string, unknown>): Promise<AdminUser> };
type PermissionService = {
  findUserPermissions(user: Pick<AdminUser, 'id'>): Promise<{ action: string }[]>;
};
type RoleService = { getSuperAdmin(): Promise<{ id: number | string }> };

const TICKET = 'plugin::strapi-tenanted.ticket';
const TICKET_LIFETIME_MS = 30_000;
const OPEN_ACTION = 'plugin::strapi-tenanted.tenants.open';
// In the metadata of a session at a tenant: which root user it belongs to
const ROOT_USER = 'strapiTenantedRootUserId';

// Nobody can receive email at .invalid, so the password can't be reset by email
const SYSTEM_EMAIL = 'system@strapi-tenanted.invalid';

const hashTicket = (ticket: string) => crypto.createHash('sha256').update(ticket).digest('hex');

/** Lets the root user into any tenant's admin panel without an account there */
const createRoot = ({ strapi }: { strapi: Core.Strapi }) => {
  const tenancy = getService(strapi, 'tenancy');
  const { rootSessionHours } = strapi.config.get<PluginConfig>('plugin::strapi-tenanted');

  /** Whether someone is still a root user who can sign in to tenants */
  const isAllowed = (userId: string): Promise<boolean> =>
    tenancy.runInControlDatabase(async () => {
      const user = await strapi.db.query('admin::user').findOne({ where: { id: userId } });
      if (!user?.isActive || user.blocked) return false;

      const permissions = strapi.service('admin::permission') as unknown as PermissionService;
      const granted = await permissions.findUserPermissions(user);
      return granted.some(({ action }) => action === OPEN_ACTION);
    });

  return {
    /** Makes a code that signs its holder in to one tenant, once, within 30 seconds */
    async createTicket(
      tenantId: string,
      { id, email }: AdminUser & { email: string }
    ): Promise<string> {
      const ticket = crypto.randomBytes(32).toString('base64url');
      const now = Date.now();

      await tenancy.runInControlDatabase(async () => {
        const tickets = strapi.db.query(TICKET);
        await tickets.deleteMany({ where: { expiresAt: { $lt: new Date(now) } } });
        await tickets.create({
          data: {
            hash: hashTicket(ticket),
            tenantId,
            userId: String(id),
            email,
            expiresAt: new Date(now + TICKET_LIFETIME_MS),
          },
        });
      });
      return ticket;
    },

    /** Uses a ticket up. Returns whose it was, or undefined if it is not valid */
    redeemTicket: (
      ticket: string,
      tenantId: string
    ): Promise<{ userId: string; email: string } | undefined> =>
      tenancy.runInControlDatabase(async () => {
        const where = { hash: hashTicket(ticket), tenantId, expiresAt: { $gt: new Date() } };
        const found = await strapi.db.query(TICKET).findOne({ where });
        if (!found) return undefined;

        // Only one of two requests at the same time gets to delete it
        const { count } = await strapi.db.query(TICKET).deleteMany({ where: { id: found.id } });
        if (count !== 1 || !(await isAllowed(found.userId))) return undefined;
        return { userId: found.userId, email: found.email };
      }),

    /** What makes a session at a tenant one of a root user, and when it ends */
    describeSession: (userId: string) => ({
      metadata: { [ROOT_USER]: userId },
      endsAt: new Date(Date.now() + rootSessionHours * 60 * 60_000),
    }),

    /**
     * Whether a session at the current tenant can go on. It always can, except for one of a root user
     * who was turned off or removed, who can't open tenants any more, or whose time is up.
     */
    async maySessionGoOn(sessionId: string): Promise<boolean> {
      const sessions = strapi.db.query('admin::session');
      const session = await sessions.findOne({ where: { sessionId } });
      const userId = session?.metadata?.[ROOT_USER];
      if (!userId) return true;

      const isInTime = new Date(session.absoluteExpiresAt) > new Date();
      if (isInTime && (await isAllowed(userId))) return true;

      // Strapi replaces a session now and then, but this one stays the same
      await sessions.deleteMany({ where: { deviceId: session.deviceId } });
      return false;
    },

    /**
     * Finds the user that the root user acts as in the current tenant. The tenant can see it in their
     * list of users. If they removed it or turned it off, this puts it back.
     */
    async ensureSystemUser(): Promise<AdminUser> {
      const users = strapi.db.query('admin::user');
      const { id: superAdminId } = await (
        strapi.service('admin::role') as unknown as RoleService
      ).getSuperAdmin();

      const existing = await users.findOne({
        where: { email: SYSTEM_EMAIL },
        populate: ['roles'],
      });
      if (!existing) {
        return (strapi.service('admin::user') as unknown as UserService).create({
          firstname: 'System',
          lastname: 'Administrator',
          email: SYSTEM_EMAIL,
          // Nobody is told this, so it can't be used to sign in
          password: crypto.randomBytes(32).toString('hex'),
          registrationToken: null,
          isActive: true,
          roles: [superAdminId],
        });
      }

      const isSuperAdmin = existing.roles.some(({ id }: AdminUser) => id === superAdminId);
      if (!existing.isActive || existing.blocked || !isSuperAdmin) {
        await users.update({
          where: { id: existing.id },
          data: { isActive: true, blocked: false, roles: [superAdminId] },
        });
      }
      return existing;
    },
  };
};

export default createRoot;
