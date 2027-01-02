#!/usr/bin/env node
// Prepares a project for tenants, and brings their databases up to date after a deploy.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { init } from './init.mts';

/** The parts of the plugin's services that this uses */
type Registry = { list(): { id: string; state: string }[] };
type Provisioner = { migrate(id: string): Promise<void> };

const USAGE = `Usage: strapi-tenanted <command>

Run this from your Strapi project.

init
  Prepares the project and its database server for tenants, and asks for what it needs.
  --control-hostname <hostname>  Where you will manage tenants
  --database-user <user>         Who can create databases and users. DATABASE_ADMIN_PASSWORD has the password
  --name <name>                  Starts the names of what it creates, for a server with several projects
  --yes                          Doesn't ask if it can go on

migrate [tenant...]
  Brings the databases of tenants up to date, after you built a new version of the project. Without any
  tenant ids, it does that for every tenant that is running or paused.
  --concurrency <number>         How many at the same time. 4 by default`;

/** The options of each command. The others would do nothing, so they are refused */
const COMMANDS: Record<string, string[] | undefined> = {
  init: ['control-hostname', 'database-user', 'name', 'yes'],
  migrate: ['concurrency'],
};
const SEE_HELP = 'Run "strapi-tenanted --help" to see what there is';

// Before Strapi reads .env
const inherited = new Set(Object.keys(process.env));

const appDir = process.cwd();
const appManifest = path.join(appDir, 'package.json');
const requireFromApp = createRequire(appManifest);

/** Only when it is needed, so that the help and what's wrong with an option are shown anywhere */
const loadStrapi = (): typeof import('@strapi/strapi') => {
  try {
    // From a folder inside the project, Node.js finds Strapi, but Strapi doesn't find the project
    fs.accessSync(appManifest);
    requireFromApp.resolve('@strapi/strapi');
  } catch {
    throw new Error(
      `Can't find a Strapi project in ${appDir}. Run this from the folder of your project, after installing its packages`
    );
  }
  return requireFromApp('@strapi/strapi');
};

// Plugins can open a port when Strapi starts, and always the same one. The server that is running usually
// has that already, and an error about it would stop this process. Nobody needs to reach this one, so
// it opens any other port, and only on this machine.
const { listen } = net.Server.prototype;
net.Server.prototype.listen = function listenAnywhere(this: net.Server, ...args: unknown[]) {
  const callbacks = args.filter((arg) => typeof arg === 'function') as (() => void)[];
  return listen.call(this, { port: 0, host: '127.0.0.1' }, ...callbacks);
};

// Like `strapi start`, this uses the last build, so it also works where the project is read-only
const findDistDir = async ({ compileStrapi }: typeof import('@strapi/strapi')) => {
  const requireFromStrapi = createRequire(requireFromApp.resolve('@strapi/strapi/package.json'));
  const { isUsingTypeScript, resolveOutDir } = requireFromStrapi('@strapi/typescript-utils');
  if (!(await isUsingTypeScript(appDir))) return appDir;

  const outDir = await resolveOutDir(appDir);
  if (fs.existsSync(path.join(outDir, 'config'))) return outDir;
  return (await compileStrapi({ appDir })).distDir;
};

// The plugin runs this for one tenant at a time, with STRAPI_TENANT set. Starting Strapi is what
// creates the tables, roles and permissions.
const migrateThisTenant = async (distDir: string) => {
  // If the server crashes, someone can try again on another one. Two at once would change the same tables.
  process.stdin.once('close', () => process.exit(1)).resume();

  const strapi = loadStrapi().createStrapi({ appDir, distDir });
  // Jobs run on the servers. This process could stop in the middle of one.
  strapi.cron.start = () => strapi.cron;
  await strapi.load();
  await strapi.destroy();
};

const initThisProject = (options: Parameters<typeof init>[1]) => {
  const strapiPackage = loadStrapi();
  let distDir: string | undefined;
  return init(
    {
      appDir,
      requireFromApp,
      inherited,
      async readConfig() {
        // Not from the last build, because the config can have changed since
        distDir ??= (await strapiPackage.compileStrapi({ appDir })).distDir;
        // This only reads the config folder, and doesn't start anything
        return strapiPackage.createStrapi({ appDir, distDir }).config;
      },
    },
    options
  );
};

const migrate = async (ids: string[], concurrency: number) => {
  const strapiPackage = loadStrapi();
  const distDir = await findDistDir(strapiPackage);
  const strapi = strapiPackage.createStrapi({ appDir, distDir });
  // This is enough to read the list of tenants, and doesn't change the control database
  await strapi.register();
  const registry = strapi.service('plugin::strapi-tenanted.registry') as unknown as Registry;
  const provisioner = strapi.service(
    'plugin::strapi-tenanted.provisioner'
  ) as unknown as Provisioner;
  const tenants = registry.list();

  const unknown = ids.filter((id) => !tenants.some((tenant) => tenant.id === id));
  if (unknown.length > 0) throw new Error(`Unknown tenants: ${unknown.join(', ')}`);

  // Deleted tenants are migrated if someone restores them
  const active = tenants.filter(({ state }) => state === 'ready' || state === 'paused');
  const queue = ids.length > 0 ? [...new Set(ids)] : active.map(({ id }) => id);
  const total = queue.length;
  if (total === 0) return console.log('There are no tenants to migrate');

  let failed = 0;
  const work = async () => {
    for (let id = queue.shift(); id; id = queue.shift()) {
      const started = Date.now();
      try {
        await provisioner.migrate(id);
        console.log(`Migrated ${id} in ${((Date.now() - started) / 1000).toFixed(1)}s`);
      } catch {
        // The plugin has already logged why
        failed += 1;
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, work));

  if (failed > 0) throw new Error(`Could not migrate ${failed} of ${total} tenants`);
};

const main = async () => {
  if (process.argv[2] === '--child') return migrateThisTenant(process.argv[3]);

  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      concurrency: { type: 'string' },
      'control-hostname': { type: 'string' },
      'database-user': { type: 'string' },
      name: { type: 'string' },
      yes: { type: 'boolean', short: 'y' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const [command, ...ids] = positionals;
  if (values.help) return console.log(USAGE);

  if (command === undefined) throw new Error(USAGE);
  const options = Object.hasOwn(COMMANDS, command) ? COMMANDS[command] : undefined;
  if (!options) throw new Error(`There is no command "${command}". ${SEE_HELP}`);
  const wrong = Object.keys(values).find((name) => !options.includes(name));
  if (wrong) throw new Error(`"${command}" has no option "--${wrong}". ${SEE_HELP}`);

  if (command === 'init') {
    if (ids.length > 0) {
      throw new Error(`"init" doesn't take "${ids[0]}". To start names with it, use --name`);
    }
    return initThisProject({
      controlHostname: values['control-hostname'],
      databaseUser: values['database-user'],
      name: values.name,
      yes: values.yes,
    });
  }

  const concurrency = Number(values.concurrency ?? 4);
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new Error(
      `"--concurrency" must be a whole number above 0, and not "${values.concurrency}"`
    );
  }
  if (process.env.STRAPI_TENANT) throw new Error('Unset STRAPI_TENANT before migrating');

  await migrate(ids, concurrency);
};

try {
  await main();
  process.exit(0);
} catch (error) {
  console.error(process.argv[2] === '--child' ? error : (error as Error).message);
  process.exit(1);
}
