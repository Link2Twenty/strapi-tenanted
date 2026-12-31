import { recordRun } from '../src/jobs';

export default ({ env }) => ({
  host: env('HOST', '127.0.0.1'),
  port: env.int('PORT', 1337),
  url: env('PUBLIC_URL'),
  // At /mcp on every hostname, for AI assistants with an Admin token
  mcp: {
    enabled: true,
  },
  app: {
    keys: env.array('APP_KEYS'),
  },
  webhooks: {
    // An entry in a release only sends "releases.publish"
    deduplicateReleaseWebhooks: true,
  },
  cron: {
    enabled: true,
    // For the tests
    tasks: env('RECORD_SCHEDULE')
      ? { recordRun: { task: recordRun, options: env('RECORD_SCHEDULE') } }
      : {},
  },
});
