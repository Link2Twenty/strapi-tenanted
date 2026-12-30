import hostname from './hostname.json';
import job from './job.json';
import tenant from './tenant.json';
import ticket from './ticket.json';

import type { Plugin } from '@strapi/types';

// Strapi creates these tables in every database, but only the ones in the control database are used
const contentTypes = {
  tenant: { schema: tenant },
  hostname: { schema: hostname },
  ticket: { schema: ticket },
  job: { schema: job },
};

export default contentTypes as unknown as Plugin.LoadedPlugin['contentTypes'];
