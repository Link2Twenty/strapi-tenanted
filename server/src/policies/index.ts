import { getService } from '../utils/get-service';

import type { Core } from '@strapi/strapi';
import type { Plugin } from '@strapi/types';

const policies: Plugin.LoadedPlugin['policies'] = {
  // A tenant's super admin has every permission in their own database. This is what stops them from
  // managing other tenants.
  'is-control': (_ctx: unknown, _config: unknown, { strapi }: { strapi: Core.Strapi }) =>
    getService(strapi, 'tenancy').isControl(),
};

export default policies;
