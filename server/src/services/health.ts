import { TenantNotReadyError } from '../utils/errors';
import { getService } from '../utils/get-service';

import type { Core } from '@strapi/strapi';
import type { TenantDetails } from './provisioner';

export type Health = {
  isHealthy: boolean;
  tenants: number;
  /** The tenants that need someone to look at them */
  problems: { id: string; hostname: string; problem: string }[];
};

const MAX_WAIT_MS = 5_000;

/** Finds the tenants that don't work, which Strapi's own health check knows nothing about */
const createHealth = ({ strapi }: { strapi: Core.Strapi }) => {
  const overrides = getService(strapi, 'overrides');
  const provisioner = getService(strapi, 'provisioner');
  const registry = getService(strapi, 'registry');
  const tenancy = getService(strapi, 'tenancy');

  const checkTenant = async (id: string): Promise<string | null> => {
    const tenant = registry.get(id);
    if (!tenant) return null;
    if (!overrides.canRead(tenant)) {
      return 'Its own settings can\'t be read. Check "secrets.encryptionKey" in config/admin';
    }

    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<string>((resolve) => {
      timer = setTimeout(
        () => resolve(`Its database did not answer in ${MAX_WAIT_MS / 1000} seconds`),
        MAX_WAIT_MS
      );
    });
    const check = tenancy.checkDatabase(tenant).then(
      () => null,
      (error: Error) => {
        const reason = error instanceof TenantNotReadyError ? error.reason : error.message;
        return reason.charAt(0).toUpperCase() + reason.slice(1);
      }
    );
    try {
      return await Promise.race([check, timeout]);
    } finally {
      clearTimeout(timer);
    }
  };

  const findProblem = async ({
    id,
    status,
    error,
    isInterrupted,
  }: TenantDetails): Promise<string | null> => {
    if (error) return error;
    if (isInterrupted) return 'A server stopped while it was being set up. Try it again';
    return status === 'ready' ? checkTenant(id) : null;
  };

  return {
    async check(): Promise<Health> {
      const tenants = await provisioner.list();
      await registry.refresh();
      const found = await Promise.all(
        tenants.map(async (tenant) => {
          const problem = await findProblem(tenant);
          return problem ? [{ id: tenant.id, hostname: tenant.hostname, problem }] : [];
        })
      );
      const problems = found.flat();
      return { isHealthy: problems.length === 0, tenants: tenants.length, problems };
    },
  };
};

export default createHealth;
