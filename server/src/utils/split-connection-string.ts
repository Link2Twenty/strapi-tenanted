import { createRequire } from 'node:module';
import path from 'node:path';

type Settings = Record<string, unknown>;

/**
 * Turns a Postgres connection string, such as the one in DATABASE_URL, into separate settings. The
 * driver lets a string win from every other setting. A tenant's own ones would then be ignored, and all
 * tenants would end up in the control database.
 */
export const splitConnectionString = (
  { connectionString, ...settings }: Settings,
  appDir: string
): Settings => {
  if (!connectionString) return settings;
  // The driver's own parser, so that this means the same as when Strapi opens the control database
  const requireFromApp = createRequire(path.join(appDir, 'package.json'));
  const requireFromDriver = createRequire(requireFromApp.resolve('pg'));
  const { parse } = requireFromDriver('pg-connection-string') as {
    parse(value: unknown): Settings;
  };
  return { ...settings, ...parse(connectionString) };
};
