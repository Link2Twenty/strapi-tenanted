import { isolateBackgroundWork } from './isolation/background';
import { isolateEmail } from './isolation/email';
import { handleErrors } from './isolation/errors';
import { isolateUploads, servePublicFolders } from './isolation/files';
import { refusePrivateAddresses } from './isolation/outgoing';
import { nameTenantInOwnRequests } from './isolation/own-requests';
import { guardRootSessions } from './isolation/root-sessions';
import { getService } from './utils/get-service';

import type { Plugin } from '@strapi/types';

const ACTIONS = {
  read: 'See tenants',
  create: 'Create tenants',
  update: 'Change hostnames, settings and connections',
  open: 'Sign in to tenants',
  pause: 'Pause and resume tenants',
  delete: 'Delete and restore tenants',
};

let stopHandlingErrors: (() => void) | undefined;
let stopNamingTenants: (() => void) | undefined;
let stopRefusing: (() => void) | undefined;

/** Gives Node.js its normal behavior back, for tests and for Strapi's own restarts */
export const cleanUp = () => {
  stopHandlingErrors?.();
  stopNamingTenants?.();
  stopRefusing?.();
};

const bootstrap: Plugin.LoadedPlugin['bootstrap'] = async ({ strapi }) => {
  const tenancy = getService(strapi, 'tenancy');

  const storage = getService(strapi, 'storage');

  // The upload plugin sets its provider while registering
  isolateUploads(strapi, storage);
  isolateEmail(strapi, tenancy, getService(strapi, 'overrides'));
  isolateBackgroundWork(strapi, tenancy);
  guardRootSessions(strapi, tenancy, getService(strapi, 'root'));
  // Strapi has added its own middlewares by now, so files get the same security headers as before
  strapi.server.use(servePublicFolders(strapi, tenancy, storage));
  stopNamingTenants = nameTenantInOwnRequests(strapi, tenancy);
  stopRefusing = refusePrivateAddresses(strapi);

  const tenant = tenancy.current();
  if (tenant) {
    strapi.log.info(`[strapi-tenanted] Working on the tenant "${tenant.id}" only`);
    await getService(strapi, 'databases').sign(tenant);
    // Super admins get every permission that exists, so a tenant's must not see these
    return;
  }

  // Not in a process for a single tenant, because there is nobody else to protect
  stopHandlingErrors = handleErrors(strapi, tenancy);

  await strapi.service('admin::permission').actionProvider.registerMany(
    Object.entries(ACTIONS).map(([uid, displayName]) => ({
      uid: `tenants.${uid}`,
      section: 'plugins',
      displayName,
      pluginName: 'strapi-tenanted',
    }))
  );
};

export default bootstrap;
