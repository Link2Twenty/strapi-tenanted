// Starts the playground like `strapi start` does, with a few addresses for code that goes wrong.
import { createRequire } from 'node:module';
import path from 'node:path';

const playground = process.cwd();
const { createStrapi } = createRequire(path.join(playground, 'package.json'))('@strapi/strapi');
const strapi = createStrapi({ appDir: playground, distDir: path.join(playground, 'dist') });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const handlers = {
  '/test-slow': async (ctx) => {
    await sleep(1500);
    ctx.body = { courses: await strapi.db.query('api::course.course').count() };
  },
  '/test-stuck': () => new Promise(() => {}),
  // Nothing can catch this, and the promise is never settled
  '/test-crash': () =>
    new Promise(() => {
      setTimeout(() => {
        throw new Error('A mistake in a callback');
      }, 20);
    }),
};

await strapi.load();
strapi.server.use((ctx, next) => (handlers[ctx.path] ? handlers[ctx.path](ctx) : next()));
await strapi.listen();
