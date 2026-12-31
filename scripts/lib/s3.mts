// Prepares the S3 server for the playground and the tests. The plugin's config creates the tenants'
// buckets itself.
import { createRequire } from 'node:module';
import path from 'node:path';

import { playground, root, run } from './playground.mts';
import type { Env } from './playground.mts';

/** The parts of Amazon's client that this uses. It is a dependency of the playground, and not of this package */
type Client = {
  send(command: unknown): Promise<{ Contents?: { Key: string }[]; Buckets?: { Name: string }[] }>;
};

const loadSdk = () => createRequire(path.join(playground, 'package.json'))('@aws-sdk/client-s3');

export const startS3 = () =>
  run('docker', ['compose', 'up', '--detach', '--wait', '--quiet-pull', 's3'], { cwd: root });

export const createS3Client = (env: Env): Client => {
  const { S3Client } = loadSdk();
  return new S3Client({
    endpoint: env.S3_ENDPOINT,
    region: 'us-east-1',
    forcePathStyle: true,
    credentials: { accessKeyId: env.S3_ACCESS_KEY_ID, secretAccessKey: env.S3_SECRET_ACCESS_KEY },
  });
};

export const createBucket = (client: Client, name: string) => {
  const { CreateBucketCommand } = loadSdk();
  return client.send(new CreateBucketCommand({ Bucket: name }));
};

export const listFiles = async (client: Client, bucket: string) => {
  const { ListObjectsV2Command } = loadSdk();
  const { Contents = [] } = await client.send(new ListObjectsV2Command({ Bucket: bucket }));
  return Contents.map(({ Key }) => Key).sort();
};

export const listBuckets = async (client: Client) => {
  const { ListBucketsCommand } = loadSdk();
  const { Buckets = [] } = await client.send(new ListBucketsCommand({}));
  return Buckets.map(({ Name }) => Name);
};

/** Creates the bucket for files that are uploaded on the control hostname */
export const prepareS3 = async (env: Env) => {
  const client = createS3Client(env);
  // The container can take a moment to answer after it has started
  for (let attempt = 1; ; attempt += 1) {
    try {
      await createBucket(client, `${env.S3_BUCKET_PREFIX}control`);
      return;
    } catch (error) {
      if ((error as Error).name === 'BucketAlreadyOwnedByYou') return;
      if (attempt === 40) throw error;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
};

/** Deletes every bucket that was created with these settings */
export const cleanS3 = async (env: Env) => {
  const prefix = env.S3_BUCKET_PREFIX;
  // Without this check, an empty prefix would match every bucket on the server
  if (!/^[a-z][a-z0-9]*-$/.test(prefix)) throw new Error(`Refusing the prefix "${prefix}"`);

  const { DeleteBucketCommand, DeleteObjectCommand } = loadSdk();
  const client = createS3Client(env);
  for (const Bucket of (await listBuckets(client)).filter((name) => name.startsWith(prefix))) {
    for (const Key of await listFiles(client, Bucket)) {
      await client.send(new DeleteObjectCommand({ Bucket, Key }));
    }
    await client.send(new DeleteBucketCommand({ Bucket }));
  }
};
