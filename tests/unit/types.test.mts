import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import ts from 'typescript';

import { root } from '../../scripts/lib/playground.mts';

describe('The types for an app', () => {
  let app: string;

  before(() => {
    app = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'strapi-tenanted-')));
    fs.mkdirSync(path.join(app, 'node_modules'));
    fs.symlinkSync(root, path.join(app, 'node_modules/strapi-tenanted'));
  });

  after(() => fs.rmSync(app, { recursive: true, force: true }));

  /** What TypeScript says about some code of an app, without the details */
  const check = (code: string, options: ts.CompilerOptions): string[] => {
    const file = path.join(app, 'index.ts');
    fs.writeFileSync(file, code);
    const program = ts.createProgram([file], {
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      types: [],
      target: ts.ScriptTarget.ES2022,
      ...options,
    });
    return ts
      .getPreEmitDiagnostics(program)
      .map(({ messageText }) => ts.flattenDiagnosticMessageText(messageText, '\n'));
  };

  // The first one is what new Strapi projects have
  const resolutions: Record<string, ts.CompilerOptions> = {
    Node: {
      module: ts.ModuleKind.CommonJS,
      moduleResolution: ts.ModuleResolutionKind.Node10,
      ignoreDeprecations: '6.0',
    },
    Bundler: {
      module: ts.ModuleKind.Preserve,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
    },
  };

  for (const [name, options] of Object.entries(resolutions)) {
    it(`describe the config and the service, with "moduleResolution": "${name}"`, () => {
      const code = `
        import type { Config, Tenancy, Tenant } from 'strapi-tenanted/strapi-server';

        export const config: Config = {
          controlHostnames: ['root.example.com'],
          provisioning: { connection: { user: 'provisioner', password: 'x' } },
          uploads: { providerOptions: ({ id }, options) => ({ ...options, rootPath: id }) },
          separateMemory: ['plugin::my-plugin'],
        };
        declare const tenancy: Tenancy;
        export const title: string = tenancy.run('acme', () => 'Title');
        export const later: () => number = tenancy.bind(() => 1);
        export const done: Promise<void> = tenancy.runForEach((tenant: Tenant) => tenant.hostname);
        export const names: string[] = tenancy.current()?.associatedHostnames ?? [];
      `;
      assert.deepEqual(check(code, options), []);

      const wrong = `
        import type { Config, Tenancy } from 'strapi-tenanted/strapi-server';
        export const config: Config = { seperateMemory: [] };
        export const read = (tenancy: Tenancy) => tenancy.current()?.connection;
      `;
      const problems = check(wrong, options);
      assert.equal(problems.length, 2, problems.join('\n'));
      assert.match(problems[0], /'seperateMemory' does not exist in type 'Config'/);
      assert.match(problems[1], /Property 'connection' does not exist/);
    });
  }
});
