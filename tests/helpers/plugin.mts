import type source from '../../server/src/index.ts';

type Lifecycle = (context: { strapi: unknown }) => Promise<void>;
type Schemas = Record<string, { schema: Schema }>;
type Schema = {
  collectionName: string;
  info: { singularName: string };
  attributes: Record<string, object>;
  indexes?: object[];
};

/** The plugin as it is published. Its types come from the source, because the build may not exist yet */
export type Built = Omit<typeof source, 'register' | 'bootstrap' | 'destroy' | 'contentTypes'> & {
  register: Lifecycle;
  bootstrap: Lifecycle;
  destroy: Lifecycle;
  contentTypes: Schemas;
};

const file = new URL('../../dist/server/index.mjs', import.meta.url).href;

export const { default: plugin } = (await import(file)) as { default: Built };
