// Runs the plugin's watch build and the playground together. `strapi develop` ignores `.yalc`,
// so this script pushes each rebuild to the playground, migrates the tenants and restarts Strapi.
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { prepareMysql, startMysql } from './lib/mysql.mts';
import {
  buildCli,
  dist,
  ensureLinked,
  playground,
  readPlaygroundEnv,
  root,
  strapiBin,
  yalcArgs,
} from './lib/playground.mts';
import type { Env } from './lib/playground.mts';
import { prepareS3, startS3 } from './lib/s3.mts';

const pluginBin = path.join(root, 'node_modules/@strapi/sdk-plugin/bin/strapi-plugin.js');

// `strapi develop` runs the server in a child process, which gets the next port up from this one.
const INSPECT_PORT = 9229;
const inspect = process.argv.includes('--inspect');

// Both bundles are written in several steps, so wait for the output to settle before pushing it.
const SETTLE_MS = 500;
const FORCE_KILL_MS = 10_000;

const log = (message: string) => console.log(`\n[dev] ${message}\n`);

const hashServerBundle = () => {
  try {
    const bundle = fs.readFileSync(path.join(dist, 'server/index.js'));
    return crypto.createHash('sha256').update(bundle).digest('hex');
  } catch {
    return undefined;
  }
};

const setup = async () => {
  const env = { ...readPlaygroundEnv(), ...process.env } as Env;
  // The watch build only makes the other two parts
  buildCli();
  startMysql();
  await prepareMysql(env);
  ensureLinked();
  if (env.UPLOAD_PROVIDER === 'aws-s3') {
    startS3();
    await prepareS3(env);
  }
};

// Tenants don't work until their tables match the app, so this has to finish before Strapi starts
const migrate = () =>
  new Promise<boolean>((resolve) => {
    const bin = path.join(dist, 'cli/strapi-tenanted.mjs');
    const child = spawn(process.execPath, [bin, 'migrate'], {
      cwd: playground,
      stdio: 'inherit',
      env: { ...process.env, NODE_ENV: 'development' },
    });
    child.once('exit', (code) => resolve(code === 0));
  });

let strapi: ChildProcess | undefined;
let runningBundle: string | undefined;
let stopping = false;

const startStrapi = () => {
  runningBundle = hashServerBundle();
  const inspectArgs = inspect ? [`--inspect=127.0.0.1:${INSPECT_PORT}`] : [];
  const child = spawn(process.execPath, [...inspectArgs, strapiBin, 'develop'], {
    cwd: playground,
    stdio: 'inherit',
  });
  strapi = child;
  child.once('exit', () => {
    if (strapi !== child) return;
    strapi = undefined;
    if (!stopping) log('Strapi exited. It will start again after the next server change.');
  });
};

const stop = (child: ChildProcess | undefined) =>
  new Promise<void>((resolve) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return resolve();
    const timer = setTimeout(() => child.kill('SIGKILL'), FORCE_KILL_MS);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill('SIGTERM');
  });

const pushToPlayground = () =>
  new Promise<boolean>((resolve) => {
    const child = spawn(process.execPath, yalcArgs('push', '--private', '--changed'), {
      cwd: root,
      stdio: ['ignore', 'ignore', 'inherit'],
    });
    child.once('exit', (code) => resolve(code === 0));
  });

const sync = async () => {
  if (!(await pushToPlayground())) {
    log('Could not push the plugin to the playground.');
    return;
  }
  const bundle = hashServerBundle();
  if (stopping || !bundle || bundle === runningBundle) return;

  log(runningBundle ? 'Server code changed, restarting Strapi...' : 'Starting Strapi...');
  const previous = strapi;
  strapi = undefined;
  await stop(previous);
  if (stopping) return;
  if (!(await migrate())) {
    log('Could not migrate every tenant. The ones that failed will not load.');
  }
  if (!stopping) startStrapi();
};

let settleTimer: NodeJS.Timeout | undefined;
let syncing = false;
let syncAgain = false;

const runSync = async () => {
  if (syncing) {
    syncAgain = true;
    return;
  }
  syncing = true;
  do {
    syncAgain = false;
    await sync();
  } while (syncAgain && !stopping);
  syncing = false;
};

await setup();

// The watch build starts by rebuilding both bundles. Wait for both, so Strapi starts only once.
const pendingBundles = new Set(['server', 'admin']);

// Watch each folder on its own: a recursive watcher crashes when a rebuild deletes subfolders.
const watchers = [...pendingBundles].map((name) => {
  const dir = path.join(dist, name);
  fs.mkdirSync(dir, { recursive: true });
  return fs.watch(dir, (_event, filename) => {
    if (!filename || !/\.m?js$/.test(filename)) return;
    if (filename === 'index.js') pendingBundles.delete(name);
    if (pendingBundles.size > 0) return;
    clearTimeout(settleTimer);
    settleTimer = setTimeout(runSync, SETTLE_MS);
  });
});

const build = spawn(process.execPath, [pluginBin, 'watch'], { cwd: root, stdio: 'inherit' });

const shutdown = async (code: number) => {
  if (stopping) return;
  stopping = true;
  watchers.forEach((watcher) => watcher.close());
  clearTimeout(settleTimer);
  await Promise.all([stop(strapi), stop(build)]);
  process.exit(code);
};

build.once('exit', (code, signal) => {
  if (stopping) return;
  log(`The plugin build stopped unexpectedly (${signal ?? `exit code ${code}`}).`);
  shutdown(code || 1);
});
process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
