import { createRequire } from 'node:module';
import path from 'node:path';

import type { Core } from '@strapi/strapi';

/** Finds the module of an upload or email provider the way that those plugins do */
export const loadProvider = <T>(
  strapi: Core.Strapi,
  plugin: 'email' | 'upload',
  name: string
): T => {
  const { pathToPlugin } = strapi.config.get<{ pathToPlugin: string }>(`enabledPlugins.${plugin}`);
  const requireFromPlugin = createRequire(path.join(pathToPlugin, 'package.json'));
  const official = `@strapi/provider-${plugin}-${name}`;
  try {
    requireFromPlugin.resolve(official);
  } catch {
    return requireFromPlugin(name);
  }
  return requireFromPlugin(official);
};
