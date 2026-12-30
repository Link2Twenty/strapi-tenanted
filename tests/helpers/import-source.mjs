import fs from 'node:fs';
import path from 'node:path';

import ts from 'typescript';

import { root } from '../../scripts/lib/playground.mjs';

/** Loads one file of the plugin that the package doesn't export. It can't import anything itself */
export const importSource = (file) => {
  const source = fs.readFileSync(path.join(root, file), 'utf8');
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  });
  return import(`data:text/javascript,${encodeURIComponent(outputText)}`);
};
