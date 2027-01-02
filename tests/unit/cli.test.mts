import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { dist } from '../../scripts/lib/playground.mts';

describe('The command, outside a Strapi project', () => {
  let empty: string;
  let project: string;

  const run = (cwd: string, ...args: string[]) => {
    const file = path.join(dist, 'cli/strapi-tenanted.mjs');
    const { status, stdout, stderr } = spawnSync(process.execPath, [file, ...args], {
      cwd,
      encoding: 'utf8',
    });
    return { status, stdout, stderr };
  };

  before(() => {
    empty = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'strapi-tenanted-')));
    // Just enough for Node.js to find Strapi from the folders in it
    project = path.join(empty, 'project');
    const strapi = path.join(project, 'node_modules/@strapi/strapi');
    fs.mkdirSync(strapi, { recursive: true });
    fs.mkdirSync(path.join(project, 'src'));
    fs.writeFileSync(path.join(project, 'package.json'), '{}');
    fs.writeFileSync(path.join(strapi, 'index.js'), '');
  });

  after(() => fs.rmSync(empty, { recursive: true, force: true }));

  it('says where to run it', () => {
    for (const cwd of [empty, path.join(project, 'src')]) {
      assert.deepEqual(run(cwd, 'migrate'), {
        status: 1,
        stdout: '',
        stderr: `Can't find a Strapi project in ${cwd}. Run this from the folder of your project, after installing its packages\n`,
      });
    }
  });

  it('still shows the help, and what is wrong with an option', () => {
    const help = run(empty, '--help');
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /^Usage: strapi-tenanted <command>.*^init$.*^migrate /ms);

    const { status, stderr } = run(empty, 'migrate', '--concurency', '2');
    assert.equal(status, 1);
    assert.match(stderr, /^Unknown option '--concurency'/);
  });

  it('says what is wrong with a command', () => {
    for (const [args, message] of [
      [['migarte'], /^There is no command "migarte"\. Run "strapi-tenanted --help"/],
      [['toString'], /^There is no command "toString"/],
      [['migrate', '--name', 'shop'], /^"migrate" has no option "--name"/],
      [['init', '--concurrency', '2'], /^"init" has no option "--concurrency"/],
      [['init', 'shop'], /^"init" doesn't take "shop"\. .*--name/],
      [['migrate', '--concurrency', 'two'], /^"--concurrency" must be a whole number .* not "two"/],
      [['migrate', '--concurrency', '0'], /^"--concurrency" must be a whole number above 0/],
      [[], /^Usage: strapi-tenanted <command>/],
    ] as const) {
      const { status, stdout, stderr } = run(empty, ...args);
      assert.deepEqual([status, stdout], [1, ''], args.join(' '));
      assert.match(stderr, message);
    }
  });
});
