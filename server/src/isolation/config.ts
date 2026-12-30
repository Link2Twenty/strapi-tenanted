import { overrideConfig } from '../utils/override-config';

import type { Core } from '@strapi/strapi';
import type { Overrides } from '../services/overrides';
import type { Tenancy } from '../services/tenancy';

/** Gives code that reads a setting the tenant's own value, if they have one */
export const isolateConfig = (strapi: Core.Strapi, tenancy: Tenancy, overrides: Overrides) =>
  overrideConfig(strapi, (name, value) => {
    const tenant = tenancy.current();
    return tenant?.config ? overrides.apply(tenant, name, value) : value;
  });
