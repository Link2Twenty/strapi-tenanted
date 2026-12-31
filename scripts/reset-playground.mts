// Deletes the playground's databases and files, so the next start creates and seeds new ones.
import fs from 'node:fs';
import path from 'node:path';

import { cleanMysql, startMysql } from './lib/mysql.mts';
import { playground, readPlaygroundEnv } from './lib/playground.mts';
import type { Env } from './lib/playground.mts';
import { cleanS3, startS3 } from './lib/s3.mts';

const env = { ...readPlaygroundEnv(), ...process.env } as Env;

const tenants = path.resolve(playground, env.TENANTS_DIRECTORY);
if (!tenants.startsWith(`${playground}${path.sep}`)) {
  throw new Error(`Refusing to delete ${tenants}, because it is outside the playground`);
}

startMysql();
await cleanMysql(env);
fs.rmSync(tenants, { recursive: true, force: true });
if (env.UPLOAD_PROVIDER === 'aws-s3') {
  startS3();
  await cleanS3(env);
}
console.log('Deleted the playground data. Run "npm run dev" to create it again.');
