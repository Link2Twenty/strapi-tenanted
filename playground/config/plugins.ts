import {
  CreateBucketCommand,
  DeleteBucketCommand,
  DeleteObjectsCommand,
  HeadBucketCommand,
  ListObjectsV2Command,
  S3Client,
} from '@aws-sdk/client-s3';

// Creating a bucket that you already have can succeed without doing anything, so check first. A new
// tenant must not get files that were left behind.
const createBucket = async (client: S3Client, Bucket: string) => {
  try {
    await client.send(new HeadBucketCommand({ Bucket }));
  } catch (error) {
    if (error.name !== 'NotFound') throw error;
    await client.send(new CreateBucketCommand({ Bucket }));
    return;
  }
  throw new Error(`The bucket ${Bucket} already exists`);
};

// Removes a bucket with everything in it. It can run again if it stopped halfway.
const deleteBucket = async (client: S3Client, Bucket: string) => {
  try {
    // A bucket has to be empty first, and S3 lists up to 1000 files at a time
    for (;;) {
      const { Contents = [] } = await client.send(new ListObjectsV2Command({ Bucket }));
      if (Contents.length === 0) break;
      const Objects = Contents.map(({ Key }) => ({ Key }));
      const { Errors = [] } = await client.send(
        new DeleteObjectsCommand({ Bucket, Delete: { Objects } })
      );
      if (Errors.length > 0) throw new Error(`Could not delete ${Errors[0].Key}`);
    }
    await client.send(new DeleteBucketCommand({ Bucket }));
  } catch (error) {
    if (error.name !== 'NoSuchBucket') throw error;
  }
};

// What Strapi's S3 provider needs, with a bucket for each tenant
const getS3Config = (env) => ({
  upload: {
    config: {
      provider: 'aws-s3',
      providerOptions: {
        s3Options: {
          endpoint: env('S3_ENDPOINT'),
          region: 'us-east-1',
          forcePathStyle: true,
          credentials: {
            accessKeyId: env('S3_ACCESS_KEY_ID'),
            secretAccessKey: env('S3_SECRET_ACCESS_KEY'),
          },
          // Strapi signs the URLs of private files. The bucket is for the control hostname.
          params: { ACL: 'private', Bucket: `${env('S3_BUCKET_PREFIX')}control` },
        },
      },
    },
  },
  uploads: {
    providerOptions: ({ id, storage }, { s3Options }) => ({
      s3Options: {
        ...s3Options,
        params: {
          ...s3Options.params,
          Bucket: storage?.bucket ?? `${env('S3_BUCKET_PREFIX')}${id}`,
        },
      },
    }),
    async setUp({ storage }, { s3Options }) {
      // A customer who brings their own bucket already has it
      if (storage?.bucket) return;
      await createBucket(new S3Client(s3Options), s3Options.params.Bucket);
    },
    async tearDown({ storage }, { s3Options }) {
      if (storage?.bucket) return;
      await deleteBucket(new S3Client(s3Options), s3Options.params.Bucket);
    },
  },
});

export default ({ env }) => {
  const s3 = env('UPLOAD_PROVIDER') === 'aws-s3' ? getS3Config(env) : undefined;

  return {
    'users-permissions': {
      config: {
        jwtSecret: env('JWT_SECRET'),
      },
    },
    ...(s3 && { upload: s3.upload }),
    // Only makes the emails, and doesn't send them anywhere
    email: {
      config: {
        provider: 'nodemailer',
        providerOptions: { jsonTransport: true },
        settings: { defaultFrom: 'app@example.com', defaultReplyTo: 'app@example.com' },
      },
    },
    'strapi-tenanted': {
      enabled: true,
      config: {
        controlHostnames: env.array('CONTROL_HOSTNAMES'),
        internalKey: env('INTERNAL_KEY'),
        provisioning: {
          connection: {
            user: env('PROVISIONER_USERNAME'),
            password: env('PROVISIONER_PASSWORD'),
          },
          databasePrefix: env('DATABASE_PREFIX'),
          maxMinutes: env.float('PROVISIONING_MAX_MINUTES', 10),
        },
        maxConnections: env.int('MAX_CONNECTIONS', 100),
        separateMemory: env.array('SEPARATE_MEMORY', []),
        backgroundWork: env.json('BACKGROUND_WORK', {}),
        pathsWithoutTenant: env.array('PATHS_WITHOUT_TENANT', []),
        allowedPrivateHosts: env.array('ALLOWED_PRIVATE_HOSTS', []),
        uploads: {
          directory: env('TENANTS_DIRECTORY', 'tenants'),
          ...s3?.uploads,
        },
      },
    }, // For the tests. After strapi-tenanted, so that it can be turned off for a tenant
    ...(env.bool('DIARY', false) && {
      diary: { enabled: true, resolve: './dist/src/plugins/diary' },
    }),
  };
};
