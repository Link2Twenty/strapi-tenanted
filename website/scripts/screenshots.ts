// Takes the website's screenshots from the playground, in Strapi's light and dark themes. It uses the
// same temporary server as the browser tests, so it never touches the development databases.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import type { Browser, Page } from '@playwright/test';
import sharp from 'sharp';

import { withRoot } from '../../scripts/lib/mysql.mts';

const website = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = path.resolve(website, '..');
const output = path.join(website, 'src/assets/screenshots');
const port = 14339;
const themes = ['light', 'dark'];

const { password, rootEmail } = JSON.parse(
  fs.readFileSync(path.join(root, 'playground/src/seed.json'), 'utf8')
);

type Box = { x: number; y: number; width: number; height: number };
type Element = { boundingBox(): Box | null | Promise<Box | null> };

const urlOf = (page: string) => `http://root.localhost:${port}${page}`;

const startServer = async () => {
  const server = spawn(process.execPath, [path.join(root, 'tests/e2e/server.mts')], {
    cwd: root,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise<void>((resolve, reject) => {
    server.stdout.on('data', (data) => {
      if (String(data).includes('Strapi started successfully')) resolve();
    });
    server.once('exit', (code) => reject(new Error(`The playground stopped with code ${code}`)));
  });
  return server;
};

// Not fetch, because it doesn't allow setting the Host header
const request = (
  method: string,
  url: string,
  { token, body }: { token?: string; body?: unknown } = {}
) =>
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  new Promise<any>((resolve, reject) => {
    const headers = {
      host: `root.localhost:${port}`,
      'content-type': 'application/json',
      ...(token && { authorization: `Bearer ${token}` }),
    };
    const req = http.request(
      { host: '127.0.0.1', port, method, path: url, headers },
      async (response) => {
        const text = (await response.setEncoding('utf8').toArray()).join('');
        if (response.statusCode! < 400) return resolve(JSON.parse(text).data);
        reject(new Error(`${method} ${url}: ${text}`));
      }
    );
    req.on('error', reject);
    req.end(body && JSON.stringify(body));
  });

const save = async (
  page: Page,
  theme: string,
  name: string,
  {
    element,
    padding = 0,
    bottom = padding,
  }: { element?: Element; padding?: number; bottom?: number } = {}
) => {
  // Lets fonts, focus rings and dialog animations settle
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(400);

  let clip;
  if (element) {
    const box = (await element.boundingBox())!;
    // Whole pixels inside it, or a line of what is behind a dialog would show
    const x = Math.ceil(box.x - padding);
    const y = Math.ceil(box.y - padding);
    clip = {
      x,
      y,
      width: Math.floor(box.x + box.width + padding) - x,
      height: Math.floor(box.y + box.height + bottom) - y,
    };
  }
  const png = await page.screenshot({ clip, animations: 'disabled' });
  await sharp(png)
    .webp({ lossless: true, effort: 6 })
    .toFile(path.join(output, `${name}-${theme}.webp`));
};

const signIn = async (browser: Browser, theme: string) => {
  const context = await browser.newContext({
    viewport: { width: 960, height: 860 },
    locale: 'en-US',
    deviceScaleFactor: 2,
  });
  await context.addInitScript((value) => {
    localStorage.setItem('STRAPI_THEME', value);
    localStorage.setItem(
      'STRAPI_GUIDED_TOUR',
      JSON.stringify({ enabled: false, tours: {}, completedActions: [] })
    );
  }, theme);
  const page = await context.newPage();
  await page.goto(urlOf('/admin/auth/login'));
  await page.getByLabel(/^Email/).fill(rootEmail);
  await page.getByLabel(/^Password/).fill(password);
  await page.getByRole('button', { name: 'Login' }).click();
  await page.waitForURL(/\/admin\/?$/);
  return page;
};

/** The page without Strapi's menu, down to the end of the table */
const saveTable = async (page: Page, theme: string, name: string) => {
  await page.goto(urlOf('/admin/plugins/strapi-tenanted'));
  await page.getByRole('button', { name: 'Edit' }).first().waitFor();
  if (name === 'problem') await page.getByText('Not working').waitFor();
  // The reason is loaded after the table
  if (name === 'interrupted') await page.getByText(/^A server stopped/).waitFor();

  const main = (await page.getByRole('main').boundingBox())!;
  const table = (await page.getByRole('grid').or(page.getByRole('table')).first().boundingBox())!;
  const element = {
    boundingBox: () => ({ ...main, height: table.y + table.height - main.y }),
  };
  await save(page, theme, name, { element, bottom: 40 });
};

const captureDialogs = async (page: Page, theme: string) => {
  await page.setViewportSize({ width: 1000, height: 1400 });
  const dialog = page.getByRole('dialog');

  await page.getByRole('button', { name: 'Create a tenant' }).click();
  await dialog.getByLabel(/^ID/).fill('northwind');
  await dialog.getByLabel(/^Hostname/).fill('cms.northwind.example');
  await dialog.getByLabel(/^Associated hostnames/).fill('app.northwind.example');
  await dialog.getByLabel(/^First name/).fill('Nina');
  await dialog.getByLabel(/^Last name/).fill('Patel');
  await dialog.getByLabel(/^Email/).fill('nina@northwind.example');
  await save(page, theme, 'create', { element: dialog });
  await dialog.getByRole('button', { name: 'Cancel' }).click();

  const row = page.getByRole('row').filter({ hasText: 'cms.acme.example' });
  await row.getByRole('button', { name: 'Edit' }).click();
  await save(page, theme, 'edit', { element: dialog });
  await dialog.getByRole('button', { name: 'Cancel' }).click();
};

fs.mkdirSync(output, { recursive: true });
const [server, browser] = await Promise.all([startServer(), chromium.launch()]);

try {
  const { token } = await request('POST', '/admin/login', {
    body: { email: rootEmail, password },
  });
  const api = (method: string, tenant = '', body: unknown = undefined) =>
    request(method, `/strapi-tenanted/tenants${tenant}`, { token, body });
  const waitUntilReady = async () => {
    while ((await api('GET')).some(({ status }: { status: string }) => status === 'provisioning')) {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  };

  await waitUntilReady();
  await api('PUT', '/acme', {
    hostname: 'cms.acme.example',
    associatedHostnames: ['app.acme.example'],
    config: {
      admin: { apiToken: { salt: 'from their old Strapi' } },
      'plugin::email': { settings: { defaultFrom: 'hello@acme.example' } },
      plugins: { graphql: { enabled: false } },
    },
  });
  await api('PUT', '/globex', {
    hostname: 'cms.globex.example',
    associatedHostnames: ['learn.globex.example'],
  });
  for (const id of ['hooli', 'initech']) {
    await api('POST', '', { id, hostname: `cms.${id}.example` });
  }
  await waitUntilReady();
  await api('POST', '/hooli/pause');
  await api('DELETE', '/initech');

  const pages = await Promise.all(themes.map((theme) => signIn(browser, theme)));
  const forEachTheme = (capture: (page: Page, theme: string) => Promise<void>) =>
    Promise.all(pages.map((page, index) => capture(page, themes[index])));

  await forEachTheme(async (page, theme) => {
    // As narrow as the table can be, because the home page shows it next to the title
    await page.setViewportSize({ width: 880, height: 860 });
    await saveTable(page, theme, 'tenants');
    await captureDialogs(page, theme);
  });

  // As if the server that was setting this one up crashed a while ago
  const setHooli = (state: string, updatedAt: Date) =>
    withRoot((connection) =>
      connection.query(
        "UPDATE `e2e-root`.strapi_tenanted_tenants SET state = ?, updated_at = ? WHERE tenant_id = 'hooli'",
        [state, updatedAt]
      )
    );
  await setHooli('provisioning', new Date(Date.now() - 60 * 60_000));
  await forEachTheme(async (page, theme) => {
    await page.setViewportSize({ width: 960, height: 860 });
    await saveTable(page, theme, 'interrupted');
  });
  await setHooli('paused', new Date());

  // As if someone forgot to migrate this one after an update
  await withRoot((connection) =>
    connection.query("UPDATE `e2e-globex`.strapi_database_schema SET hash = 'old'")
  );
  await forEachTheme(async (page, theme) => {
    await page.setViewportSize({ width: 960, height: 860 });
    await saveTable(page, theme, 'problem');
  });
  console.log(`Saved the screenshots to ${path.relative(process.cwd(), output)}`);
} finally {
  await browser.close();
  server.removeAllListeners('exit');
  server.kill('SIGTERM');
}
