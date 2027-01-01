import fs from 'node:fs';
import path from 'node:path';

import { ALWAYS_ON } from './always-on';

import type { Core } from '@strapi/strapi';

type EnabledPlugins = Record<string, { pathToPlugin?: string }>;

// Node.js keeps 10 by default, and most of those are Strapi's own
const DEEP_STACK_LIMIT = 50;

const findRealPath = (folder: string) => {
  try {
    return fs.realpathSync(folder);
  } catch {
    return folder;
  }
};

/** The name of the plugin whose code led here, if the stack still has it. Not for Strapi's own ones */
export const findCallingPlugin = (strapi: Core.Strapi): string | undefined => {
  const { stackTraceLimit } = Error;
  Error.stackTraceLimit = DEEP_STACK_LIMIT;
  const { stack = '' } = new Error();
  Error.stackTraceLimit = stackTraceLimit;

  const folders = Object.entries(strapi.config.get<EnabledPlugins>('enabledPlugins') ?? {})
    .filter(([name, { pathToPlugin }]) => pathToPlugin && !ALWAYS_ON.includes(name))
    .map(([name, { pathToPlugin }]) => [name, findRealPath(pathToPlugin!) + path.sep]);
  // The last one that was called comes first
  for (const line of stack.split('\n')) {
    const found = folders.find(([, folder]) => line.includes(folder));
    if (found) return found[0];
  }
  return undefined;
};
