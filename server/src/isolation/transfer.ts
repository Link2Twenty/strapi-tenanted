import { overrideConfig } from '../utils/override-config';

import type { Core } from '@strapi/strapi';

/**
 * Turns `strapi transfer` off, with the setting that Strapi has for it. While a transfer is connected,
 * Strapi stops running lifecycle hooks in the whole process. Every tenant would then miss their hooks,
 * and get entries without the dates that they were created and updated.
 */
export const disableTransfers = (strapi: Core.Strapi) =>
  overrideConfig(strapi, (name, value) =>
    name === 'server.transfer.remote.enabled' ? false : value
  );
