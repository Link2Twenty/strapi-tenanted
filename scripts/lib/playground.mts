// Shared by the dev, test and playground scripts: keeps the build fresh and the playground linked.
import { spawnSync } from 'node:child_process';
import type { SpawnSyncOptions } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

/** Settings for the playground, like in its .env file */
export type Env = Record<string, string>;

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
export const playground = path.join(root, 'playground');
export const dist = path.join(root, 'dist');
export const strapiBin = path.join(playground, 'node_modules/@strapi/strapi/bin/strapi.js');
export const yalcBin = path.join(root, 'node_modules/yalc/src/yalc.js');

// yalc's default store is shared by the whole machine, so a second clone of this repository would
// push its build into this one's playground. Each clone keeps its own store instead.
const yalcStore = path.join(root, '.yalc-store');
export const yalcArgs = (...args: string[]) => [yalcBin, ...args, '--store-folder', yalcStore];

const linkedPlugin = path.join(playground, 'node_modules/strapi-tenanted');
const yalcPlugin = path.join(playground, '.yalc/strapi-tenanted');
const linkedCommand = path.join(playground, 'node_modules/.bin/strapi-tenanted');

export const run = (command: string, args: string[], options?: SpawnSyncOptions) => {
  const { status } = spawnSync(command, args, { cwd: root, stdio: 'inherit', ...options });
  if (status !== 0) process.exit(status ?? 1);
};

const runNpm = (args: string[], options?: SpawnSyncOptions) =>
  run('npm', args, { shell: process.platform === 'win32', ...options });

/** Creates playground/.env if it is missing, and returns what is in it */
export const readPlaygroundEnv = (): Env => {
  const envFile = path.join(playground, '.env');
  if (!fs.existsSync(envFile)) {
    fs.copyFileSync(path.join(playground, '.env.example'), envFile);
    console.log('Created playground/.env from .env.example');
  }
  return parseEnv(fs.readFileSync(envFile, 'utf8')) as Env;
};

const readJson = (file: string) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
};

// Folders count too: deleting a file only changes the time on the folder that held it.
const newestChange = (target: string): number => {
  const stats = fs.statSync(target);
  if (!stats.isDirectory()) return stats.mtimeMs;
  const children = fs.readdirSync(target).map((name) => newestChange(path.join(target, name)));
  return Math.max(stats.mtimeMs, ...children);
};

/** Each part of the build, and the files that it makes */
const BUNDLES = {
  server: ['index.js', 'index.mjs'],
  admin: ['index.js', 'index.mjs'],
  cli: ['init.mjs', 'strapi-tenanted.mjs'],
};

const isBundleStale = ([name, files]: [string, string[]]) => {
  const outputs = files.map((file) => path.join(dist, name, file));
  if (!outputs.every((file) => fs.existsSync(file))) return true;

  const built = Math.min(...outputs.map((file) => fs.statSync(file).mtimeMs));
  const changed = Math.max(
    newestChange(path.join(root, name)),
    newestChange(path.join(root, 'package.json'))
  );
  return changed > built;
};

/** Compiles the command that people run, because Node.js doesn't take TypeScript from node_modules */
export const buildCli = () => runNpm(['run', '--silent', 'build:cli']);

export const ensureBuilt = () => {
  if (!Object.entries(BUNDLES).some(isBundleStale)) return;
  console.log('The source changed since the last build, rebuilding the plugin...');
  runNpm(['run', 'build']);
};

const readDependencies = (dir: string) => {
  const pkg = readJson(path.join(dir, 'package.json'));
  return pkg && JSON.stringify([pkg.dependencies, pkg.peerDependencies]);
};

const isLinked = () => {
  if (!fs.existsSync(strapiBin) || !fs.existsSync(yalcPlugin)) return false;

  // It must be a symlink: Vite never notices changes to a real folder inside node_modules.
  if (!fs.lstatSync(linkedPlugin, { throwIfNoEntry: false })?.isSymbolicLink()) return false;

  // A copied or moved clone can still point at the original's playground.
  if (!fs.existsSync(linkedPlugin)) return false;
  if (fs.realpathSync(linkedPlugin) !== fs.realpathSync(yalcPlugin)) return false;

  // It can point at where the command was in an older version.
  if (!fs.existsSync(linkedCommand)) return false;

  // yalc only pushes to the folders listed here.
  const installations = readJson(path.join(yalcStore, 'installations.json'));
  if (!installations?.['strapi-tenanted']?.includes(playground)) return false;

  return readDependencies(linkedPlugin) === readDependencies(root);
};

export const linkPlayground = () => {
  ensureBuilt();
  // yalc can't replace a link that leads nowhere
  fs.rmSync(linkedCommand, { force: true });
  run(process.execPath, yalcArgs('publish', '--private', '--no-scripts'));
  run(process.execPath, yalcArgs('add', 'strapi-tenanted'), { cwd: playground });
  run(process.execPath, yalcArgs('link', 'strapi-tenanted'), { cwd: playground });
  runNpm(['install', '--prefer-offline', '--no-audit', '--no-fund'], { cwd: playground });
};

export const ensureLinked = () => {
  if (isLinked()) return;
  console.log('Linking the plugin into the playground...');
  linkPlayground();
};

export const pushToPlayground = () =>
  run(process.execPath, yalcArgs('push', '--private', '--changed'));

/** Compiles the playground's TypeScript once, because the tests that use it run at the same time */
export const compilePlayground = () =>
  createRequire(path.join(playground, 'package.json'))('@strapi/strapi').compileStrapi({
    appDir: playground,
  });
