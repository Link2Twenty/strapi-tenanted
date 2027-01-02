// Tests run against the built plugin, so rebuild it first if the source has changed. With
// --playground, the playground gets the same build and is compiled. With --servers, the databases and the S3
// server for the integration tests are started.
import {
  compilePlayground,
  ensureBuilt,
  ensureLinked,
  pushToPlayground,
} from './lib/playground.mts';
import { startServers } from './lib/servers.mts';

ensureBuilt();

if (process.argv.includes('--playground')) {
  ensureLinked();
  pushToPlayground();
  await compilePlayground();
}

if (process.argv.includes('--servers')) startServers();
