// Tests run against the built plugin, so rebuild it first if the source has changed. With
// --playground, the playground gets the same build and is compiled.
import {
  compilePlayground,
  ensureBuilt,
  ensureLinked,
  pushToPlayground,
} from './lib/playground.mjs';

ensureBuilt();

if (process.argv.includes('--playground')) {
  ensureLinked();
  pushToPlayground();
  await compilePlayground();
}
