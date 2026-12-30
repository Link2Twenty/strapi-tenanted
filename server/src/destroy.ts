import { cleanUp } from './bootstrap';
import { getService } from './utils/get-service';

import type { Plugin } from '@strapi/types';

const destroy: Plugin.LoadedPlugin['destroy'] = async ({ strapi }) => {
  cleanUp();
  getService(strapi, 'jobs').stop();
  await getService(strapi, 'provisioner').stop();
};

export default destroy;
