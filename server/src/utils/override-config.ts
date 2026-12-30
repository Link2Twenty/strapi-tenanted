import type { Core } from '@strapi/strapi';

/**
 * Changes what strapi.config.get returns, for Strapi's own code as well. The callback gets the name of
 * the setting and its value, and returns the value to use.
 */
export const overrideConfig = (
  strapi: Core.Strapi,
  override: (name: string, value: unknown) => unknown
) => {
  const { config } = strapi;
  const get = config.get.bind(config);

  config.get = ((path: Parameters<typeof get>[0], defaultValue?: unknown) => {
    const name = Array.isArray(path) ? path.join('.') : String(path);
    // Strapi still accepts the old way to write the name of a plugin's settings
    return override(name.replace(/^plugin\./, 'plugin::'), get(path, defaultValue));
  }) as typeof config.get;
};
