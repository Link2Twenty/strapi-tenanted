// Starts the built playground with new, seeded databases for the browser tests.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parseEnv } from 'node:util';

import { cleanMysql, prepareMysql, server, startMysql } from '../../scripts/lib/mysql.mts';
import { playground, strapiBin } from '../../scripts/lib/playground.mts';

const env = {
  ...process.env,
  ...parseEnv(fs.readFileSync(path.join(playground, '.env.example'), 'utf8')),
  // The playground only seeds its databases in development
  NODE_ENV: 'development',
  PORT: '14339',
  PUBLIC_URL: 'http://root.localhost:14339',
  DATABASE_HOST: server.host,
  DATABASE_PORT: String(server.port),
  DATABASE_NAME: 'e2e-root',
  DATABASE_USERNAME: 'e2e-root',
  PROVISIONER_USERNAME: 'e2e-creator',
  DATABASE_PREFIX: 'e2e-',
  UPLOAD_PROVIDER: 'local',
  TENANTS_DIRECTORY: '.tmp/e2e-tenants',
  STRAPI_TELEMETRY_DISABLED: 'true',
};

startMysql();
await cleanMysql(env);
fs.rmSync(path.join(playground, env.TENANTS_DIRECTORY), { recursive: true, force: true });
await prepareMysql(env);

const strapi = spawn(process.execPath, [strapiBin, 'start'], {
  cwd: playground,
  stdio: 'inherit',
  env,
});
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => strapi.kill(signal));
strapi.once('exit', (code) => process.exit(code ?? 0));
