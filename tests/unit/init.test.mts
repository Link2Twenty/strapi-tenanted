import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { parseEnv } from 'node:util';

import { dist } from '../../scripts/lib/playground.mts';

const { changeEnv } = (await import(
  pathToFileURL(path.join(dist, 'cli/init.mjs')).href
)) as typeof import('../../cli/init.mts');

describe('The settings that "strapi-tenanted init" saves', () => {
  it('replace what was there, which stays as a comment', () => {
    const before = 'HOST=0.0.0.0\nDATABASE_NAME="shop"\nexport DATABASE_PASSWORD=a$&b\nPORT=1337';
    const values = { DATABASE_NAME: 'control', DATABASE_PASSWORD: 'x$1-_', ADDED: 'yes' };
    const after = changeEnv(before, values);

    assert.deepEqual({ ...parseEnv(after) }, { HOST: '0.0.0.0', PORT: '1337', ...values });
    assert.match(after, /^# Before strapi-tenanted: DATABASE_NAME="shop"$/m);
    assert.match(after, /^# Before strapi-tenanted: export DATABASE_PASSWORD=a\$&b$/m);
    assert.match(after, /\nPORT=1337\n\n# For strapi-tenanted\nADDED=yes\n$/);
  });

  it('win from every line with the same name', () => {
    const before =
      'DATABASE_NAME=first\nPORT=1337\n  DATABASE_NAME=second\nexport DATABASE_NAME=third\n';
    const after = changeEnv(before, { DATABASE_NAME: 'control' });
    assert.deepEqual({ ...parseEnv(after) }, { DATABASE_NAME: 'control', PORT: '1337' });
    assert.equal(after.match(/^DATABASE_NAME=/gm)?.length, 1);
    for (const old of [
      'DATABASE_NAME=first',
      '  DATABASE_NAME=second',
      'export DATABASE_NAME=third',
    ]) {
      assert.ok(after.includes(`# Before strapi-tenanted: ${old}\n`), old);
    }
  });

  it('are not confused by comments and similar names', () => {
    const before = '#DATABASE_NAME=old\nMY_DATABASE_NAME=mine\nDATABASE_NAME_2=two\n';
    assert.equal(
      changeEnv(before, { DATABASE_NAME: 'control' }),
      `${before}\n# For strapi-tenanted\nDATABASE_NAME=control\n`
    );
    assert.equal(changeEnv('', { A: '1' }), '# For strapi-tenanted\nA=1\n');
  });
});
