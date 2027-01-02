import { expect, test } from '@playwright/test';
import type { Cookie, Page } from '@playwright/test';

import { withRoot } from '../../scripts/lib/mysql.mts';
import seed from '../../playground/src/seed.json' with { type: 'json' };

const urlOf = (host: string, path: string) => `http://${host}.localhost:14339${path}`;
const adminOf = (tenant: string) => `admin@${tenant}.example.com`;

type Seeded = keyof typeof seed.tenants;

const COURSES = '/admin/content-manager/collection-types/api::course.course';
const TENANTS = '/admin/plugins/strapi-tenanted';

const login = async (page: Page, host: string, email: string) => {
  await page.goto(urlOf(host, '/admin/auth/login'));
  await page.getByLabel(/^Email/).fill(email);
  await page.getByLabel(/^Password/).fill(seed.password);
  await page.getByRole('button', { name: 'Login' }).click();
};

const expectDashboard = (page: Page, host: string) =>
  expect(page).toHaveURL(new RegExp(`^${urlOf(host, '/admin/?$')}`));

const tenantRow = (page: Page, id: string) =>
  page.getByRole('row').filter({ hasText: `${id}.localhost` });

const expectReady = (page: Page, id: string) =>
  expect(tenantRow(page, id).getByText('Ready')).toBeVisible({ timeout: 30_000 });

// Strapi only allows a few logins in a row, so the tests share one for the root user
let rootCookies: Cookie[];
const openAsRoot = async (page: Page, path = TENANTS) => {
  await page.context().addCookies(rootCookies);
  await page.goto(urlOf('root', path));
};

// The playground sets its tenants up after it has started
test.beforeAll(async ({ browser }) => {
  const page = await browser.newPage();
  await login(page, 'root', seed.rootEmail);
  await expectDashboard(page, 'root');
  await page.goto(urlOf('root', TENANTS));
  for (const id of Object.keys(seed.tenants)) await expectReady(page, id);
  rootCookies = await page.context().cookies();
  await page.close();
});

test('shows each tenant only its own content', async ({ page }) => {
  // The same browser stays signed in to both
  for (const tenant of ['acme', 'globex']) {
    await login(page, tenant, adminOf(tenant));
    await expectDashboard(page, tenant);
  }

  for (const [tenant, other] of [
    ['acme', 'globex'],
    ['globex', 'acme'],
  ]) {
    await page.goto(urlOf(tenant, COURSES));
    for (const title of Object.keys(seed.tenants[tenant as Seeded].courses)) {
      await expect(page.getByRole('gridcell', { name: title })).toBeVisible();
    }
    for (const title of Object.keys(seed.tenants[other as Seeded].courses)) {
      await expect(page.getByText(title)).toHaveCount(0);
    }
  }
});

test("does not sign an admin in to another tenant's site", async ({ page }) => {
  await login(page, 'acme', adminOf('acme'));
  await expectDashboard(page, 'acme');

  await page.goto(urlOf('globex', '/admin'));
  await expect(page).toHaveURL(/\/admin\/auth\/login/);

  await login(page, 'globex', adminOf('acme'));
  await expect(page.getByText('Invalid credentials')).toBeVisible();
});

test('only shows the list of tenants to the root user', async ({ page }) => {
  await login(page, 'acme', adminOf('acme'));
  await expectDashboard(page, 'acme');
  await expect(page.getByRole('link', { name: 'Content Manager' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Tenants' })).toHaveCount(0);

  await openAsRoot(page, '/admin');
  await expect(page.getByRole('link', { name: 'Tenants' })).toBeVisible();
});

test('opens a tenant as the root user, even when signed in there as someone else', async ({
  page,
}) => {
  await login(page, 'acme', adminOf('acme'));
  await expectDashboard(page, 'acme');

  await openAsRoot(page);
  await tenantRow(page, 'acme').getByRole('button', { name: 'Open' }).click();

  await expectDashboard(page, 'acme');
  await page.goto(urlOf('acme', '/admin/me'));
  await expect(page.getByLabel(/^Email/)).toHaveValue('system@strapi-tenanted.invalid');
  await page.goto(urlOf('acme', COURSES));
  await expect(page.getByRole('gridcell', { name: 'Forklift safety' })).toBeVisible();
});

test('creates a tenant that its first admin can use straight away', async ({ page, browser }) => {
  await openAsRoot(page);

  await page.getByRole('button', { name: 'Create a tenant' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel(/^ID/).fill('acme');
  await dialog.getByLabel(/^Hostname/).fill('initech.localhost');
  await dialog.getByLabel(/^Associated hostnames/).fill('app.initech.localhost');
  await dialog.getByLabel(/^First name/).fill('Bill');
  await dialog.getByLabel(/^Last name/).fill('Lumbergh');
  await dialog.getByLabel(/^Email/).fill('bill@initech.example.com');
  await dialog.getByRole('button', { name: 'Create a tenant' }).click();
  await expect(dialog.getByRole('alert')).toContainText('already used');
  // Next to the buttons, and not at the end of what scrolls
  await expect(dialog.getByRole('alert')).toBeInViewport({ ratio: 1 });

  await dialog.getByLabel(/^ID/).fill('initech');
  await dialog.getByRole('button', { name: 'Create a tenant' }).click();
  const registrationUrl = await dialog.getByLabel('Registration link').inputValue();
  await dialog.getByRole('button', { name: 'Close' }).last().click();
  await expectReady(page, 'initech');

  const context = await browser.newContext();
  const visitor = await context.newPage();
  await visitor.goto(registrationUrl);
  await visitor.getByLabel(/^Password/).fill(seed.password);
  await visitor.getByLabel(/^Confirm Password/).fill(seed.password);
  await visitor.getByRole('button', { name: "Let's start" }).click();
  await expect(visitor.getByRole('link', { name: 'Content Manager' })).toBeVisible();
  expect(new URL(visitor.url()).hostname).toBe('initech.localhost');
  await context.close();
});

test('shows what is wrong at the field that it is about', async ({ page }) => {
  await openAsRoot(page);
  await page.getByRole('button', { name: 'Create a tenant' }).click();
  const dialog = page.getByRole('dialog');
  const id = dialog.getByLabel(/^ID/);
  const email = dialog.getByLabel(/^Email/);
  await id.fill('Umbrella Corp');
  await dialog.getByLabel(/^Hostname/).fill('umbrella.localhost');
  await dialog.getByLabel(/^First name/).fill('Alice');
  await dialog.getByLabel(/^Last name/).fill('Abernathy');
  await email.fill('alice@umbrella.example.com');

  // The form is longer than the window, so the field is out of view by now
  await expect(id).not.toBeInViewport();
  await email.press('Enter');
  await expect(id).toBeFocused();
  await expect(id).toHaveAttribute('aria-invalid', 'true');
  await expect(id).toHaveAccessibleDescription(/must be up to 24 lowercase letters/);
  await expect(dialog.getByText(/must be up to 24 lowercase letters/)).toBeInViewport({ ratio: 1 });
  await expect(email).not.toHaveAttribute('aria-invalid', 'true');

  // The other way around: wrong at the end, and sent from the start
  await id.fill('umbrella');
  await dialog.getByLabel('Password', { exact: true }).fill('weak');
  await id.press('Enter');
  const message = dialog.getByText(/must have at least 8 characters/);
  await expect(message).toBeInViewport({ ratio: 1 });
  await expect(id).not.toHaveAttribute('aria-invalid', 'true');
  await expect(tenantRow(page, 'umbrella')).toHaveCount(0);
});

test('does not lose the link for the first admin', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const registrationUrl = 'https://umbrella.example.com/admin/auth/register?registrationToken=a';
  let answer = () => {};
  await page.route('**/strapi-tenanted/tenants', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    await new Promise<void>((resolve) => (answer = resolve));
    return route.fulfill({ status: 202, json: { data: { registrationUrl } } });
  });
  await openAsRoot(page);
  await page.getByRole('button', { name: 'Create a tenant' }).click();
  const dialog = page.getByRole('dialog');
  const clickNextToIt = () => page.mouse.click(5, 360);
  await dialog.getByLabel(/^ID/).fill('umbrella');
  await dialog.getByLabel(/^Hostname/).fill('umbrella.localhost');
  await dialog.getByLabel(/^First name/).fill('Alice');
  await dialog.getByLabel(/^Last name/).fill('Abernathy');
  await dialog.getByLabel(/^Email/).fill('alice@umbrella.example.com');
  await clickNextToIt();
  await expect(dialog.getByLabel(/^ID/)).toHaveValue('umbrella');

  await dialog.getByRole('button', { name: 'Create a tenant' }).click();
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeDisabled();
  await page.keyboard.press('Escape');
  answer();
  const link = dialog.getByLabel('Registration link');
  await expect(link).toHaveValue(registrationUrl);
  await clickNextToIt();
  await expect(link).toBeVisible();

  await dialog.getByRole('button', { name: 'Copy link' }).click();
  await expect(page.getByText('Link copied')).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(registrationUrl);
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
});

test('keeps what was filled in when Strapi does not answer', async ({ page }) => {
  await openAsRoot(page);
  await page.route('**/strapi-tenanted/tenants/*', (route) => route.abort());
  await tenantRow(page, 'globex').getByRole('button', { name: 'Edit' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel(/^Associated hostnames/).fill('new.globex.localhost');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog.getByRole('alert')).toContainText('What you filled in is still here');
  await expect(dialog.getByLabel(/^Associated hostnames/)).toHaveValue('new.globex.localhost');
});

test('creates a tenant whose first admin already has a password', async ({ page, browser }) => {
  await openAsRoot(page);
  await page.getByRole('button', { name: 'Create a tenant' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel(/^ID/).fill('hooli');
  await dialog.getByLabel(/^Hostname/).fill('hooli.localhost');
  await dialog.getByLabel(/^First name/).fill('Gavin');
  await dialog.getByLabel(/^Last name/).fill('Belson');
  await dialog.getByLabel(/^Email/).fill('gavin@hooli.example.com');

  const password = dialog.getByLabel('Password', { exact: true });
  await password.fill('weak');
  await dialog.getByRole('button', { name: 'Show password' }).click();
  await expect(password).toHaveAttribute('type', 'text');
  await dialog.getByRole('button', { name: 'Create a tenant' }).click();
  await expect(password).toHaveAccessibleDescription(/must have at least 8 characters/);
  await password.fill(seed.password);
  await dialog.getByRole('button', { name: 'Create a tenant' }).click();
  // There is no link to pass on
  await expect(dialog).toHaveCount(0);
  await expectReady(page, 'hooli');

  // The first visit goes to the login page, not to a page for creating the first user
  const context = await browser.newContext();
  const visitor = await context.newPage();
  await visitor.goto(urlOf('hooli', '/admin'));
  await expect(visitor).toHaveURL(/\/admin\/auth\/login/);
  await login(visitor, 'hooli', 'gavin@hooli.example.com');
  await expectDashboard(visitor, 'hooli');
  await context.close();
});

test('pauses, deletes and restores a tenant', async ({ page, request }) => {
  // Outside a browser, .localhost addresses don't work everywhere
  const getStatus = async () => {
    const headers = { host: 'globex.localhost' };
    return (await request.get('http://127.0.0.1:14339/admin/init', { headers })).status();
  };

  await openAsRoot(page);
  const row = tenantRow(page, 'globex');
  const click = (name: string) => row.getByRole('button', { name }).click();

  await click('Pause');
  await expect(row.getByText('Paused')).toBeVisible();
  await expect(row.getByRole('button', { name: 'Open' })).toHaveCount(0);
  expect(await getStatus()).toBe(503);
  await click('Resume');
  await expectReady(page, 'globex');
  expect(await getStatus()).toBe(200);

  const dialog = page.getByRole('alertdialog');
  await click('Delete');
  await expect(dialog.getByText('Delete globex?')).toBeVisible();
  await expect(dialog.getByText('You can restore everything for 30 days')).toBeVisible();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expectReady(page, 'globex');

  await click('Delete');
  await dialog.getByRole('button', { name: 'Delete' }).click();
  await expect(row.getByText('Deleted', { exact: true })).toBeVisible();
  await expect(row.getByText(/Removed for good on \w+ \d+, \d{4}/)).toBeVisible();
  expect(await getStatus()).toBe(404);

  await click('Restore');
  await expectReady(page, 'globex');
  expect(await getStatus()).toBe(200);
});

test('changes the hostnames of a tenant', async ({ page }) => {
  await openAsRoot(page);

  const row = page.getByRole('row').filter({ hasText: 'app.globex.localhost' });
  await row.getByRole('button', { name: 'Edit' }).click();
  const dialog = page.getByRole('dialog');
  const hostname = dialog.getByLabel(/^Hostname/);
  await expect(hostname).toHaveValue('globex.localhost');
  await hostname.fill('acme.localhost');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog.getByRole('alert')).toContainText('already used');
  await hostname.fill('cms-globex.localhost');
  await expect(dialog.getByLabel(/^Associated hostnames/)).toHaveValue('app.globex.localhost');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toHaveCount(0);

  // Opens it at the new hostname
  await row.getByRole('button', { name: 'Open' }).click();
  await expectDashboard(page, 'cms-globex');
});

test('gives a tenant settings of their own', async ({ page }) => {
  await openAsRoot(page);
  await tenantRow(page, 'acme').getByRole('button', { name: 'Edit' }).click();
  const dialog = page.getByRole('dialog');
  const settings = dialog.getByLabel(/^Own settings/);
  await settings.fill('{ "admin": ');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(settings).toHaveAccessibleDescription(/have to be a JSON object/);
  await settings.fill('{ "server": { "port": 80 } }');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(settings).toHaveAccessibleDescription(/can't change "server"/);
  await settings.fill('{ "admin": { "apiToken": { "salt": "from-their-old-strapi" } } }');
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toHaveCount(0);

  // Says that there is one, but not what it is
  await tenantRow(page, 'acme').getByRole('button', { name: 'Edit' }).click();
  await expect(dialog.getByText('This tenant now has: admin.apiToken.salt.')).toBeVisible();
  await expect(page.getByText('from-their-old-strapi')).toHaveCount(0);
});

test('turns a plugin off for one tenant, and on again', async ({ page }) => {
  const ask = (tenant: string) =>
    page.request.post('http://127.0.0.1:14339/graphql', {
      headers: { host: `${tenant}.localhost:14339` },
      data: { query: '{ __typename }' },
    });
  await openAsRoot(page);
  const dialog = page.getByRole('dialog');
  const graphql = dialog.getByRole('group', { name: 'Plugins' }).getByRole('checkbox', {
    name: 'GraphQL',
  });
  const edit = () => tenantRow(page, 'acme').getByRole('button', { name: 'Edit' }).click();

  await edit();
  await graphql.uncheck();
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toHaveCount(0);
  expect((await ask('acme')).status()).toBe(404);

  await edit();
  await expect(graphql).not.toBeChecked();
  // It has a checkbox, so it isn't listed as a setting as well
  await expect(dialog.getByText('plugins.graphql')).toHaveCount(0);
  await graphql.check();
  await dialog.getByRole('button', { name: 'Save' }).click();
  await expect(dialog).toHaveCount(0);
  expect((await ask('acme')).status()).toBe(200);
});

test('can continue with a tenant when the server that was setting it up stopped', async ({
  page,
}) => {
  await withRoot((connection) =>
    connection.query(
      "UPDATE `e2e-root`.strapi_tenanted_tenants SET state = 'provisioning', updated_at = ? WHERE tenant_id = 'initech'",
      [new Date(Date.now() - 16 * 60_000)]
    )
  );
  await openAsRoot(page);
  const row = tenantRow(page, 'initech');
  await expect(row.getByText('Interrupted')).toBeVisible();
  await expect(row.getByText(/^A server stopped while it was being set up/)).toBeVisible();

  await row.getByRole('button', { name: 'Try again' }).click();
  await expectReady(page, 'initech');
  await expect(row.getByRole('button', { name: 'Try again' })).toHaveCount(0);
});

test('can finish a change that the app could not handle', async ({ page }) => {
  await withRoot((connection) =>
    connection.query(
      "UPDATE `e2e-root`.strapi_tenanted_tenants SET error = 'bootstrap failed' WHERE tenant_id = 'initech'"
    )
  );
  await openAsRoot(page);
  const row = tenantRow(page, 'initech');
  await expect(row.getByText('bootstrap failed')).toBeVisible();
  // It works, so it can still be opened
  await expect(row.getByText('Ready')).toBeVisible();
  await expect(row.getByRole('button', { name: 'Open' })).toBeVisible();

  await row.getByRole('button', { name: 'Try again' }).click();
  await expect(row.getByText('Updating after a change')).toBeVisible();
  // The page notices by itself that it is done
  await expect(row.getByText('Updating after a change')).toHaveCount(0, { timeout: 30_000 });
  await expect(row.getByText('bootstrap failed')).toHaveCount(0);
  await expect(row.getByRole('button', { name: 'Try again' })).toHaveCount(0);
});

test('keeps everything about a tenant in view, also on a phone', async ({ page }) => {
  const acme = {
    id: 'acme',
    hostname: 'acme.localhost',
    associatedHostnames: ['app', 'shop', 'www', 'a-very-long-name-for-a-website'].map(
      (name) => `${name}.acme.example.com`
    ),
    status: 'ready',
    error: "Access denied for user 'provisioner'@'%' to database 'tenant-acme'",
  };
  const deleted = {
    id: 'a-customer-with-a-long-id',
    hostname: 'cms.a-customer-with-a-long-id.example.com',
    associatedHostnames: [],
    status: 'deleted',
    error: null,
    purgeAt: '2027-09-30T12:00:00.000Z',
  };
  await page.route('**/strapi-tenanted/tenants', (route) =>
    route.fulfill({ json: { data: [acme, deleted], meta: { keepDeletedForDays: 30 } } })
  );
  await openAsRoot(page);

  const row = page.getByRole('row').filter({ hasText: 'shop.acme.example.com' });
  for (const width of [1280, 768, 390]) {
    await page.setViewportSize({ width, height: 900 });
    for (const name of ['Open', 'Edit', 'Try again', 'Pause', 'Delete']) {
      // With whose it is, for someone who can't see the row
      const button = row.getByRole('button', { name: `${name} acme`, exact: true });
      await button.scrollIntoViewIfNeeded();
      const { x, width: size } = (await button.boundingBox())!;
      expect(x + size, `${name} at ${width}`).toBeLessThanOrEqual(width);
    }
    const hidden = await page
      .getByRole('grid')
      .evaluate((table) => table.parentElement!.scrollWidth - table.parentElement!.clientWidth);
    expect(hidden, `hidden at ${width}`).toBe(0);
    await expect(row.getByText('Ready')).toBeInViewport();
  }
});

test('has all buttons next to each other when there is room', async ({ page }) => {
  await page.setViewportSize({ width: 880, height: 800 });
  await openAsRoot(page);
  const buttons = tenantRow(page, 'acme').getByRole('button');
  await expect(buttons).toHaveText(['Open', 'Edit', 'Pause', 'Delete']);
  const tops = await buttons.evaluateAll((all) =>
    all.map((one) => one.getBoundingClientRect().top)
  );
  expect(new Set(tops).size).toBe(1);
});

test('notices that a problem is over', async ({ page }) => {
  let problems = [{ id: 'acme', problem: "Its database can't be read" }];
  await page.route('**/strapi-tenanted/problems', (route) =>
    route.fulfill({ json: { data: problems } })
  );
  await openAsRoot(page);
  const row = tenantRow(page, 'acme');
  await expect(row.getByText('Not working')).toBeVisible();
  problems = [];
  await row.getByRole('button', { name: 'Pause' }).click();
  await row.getByRole('button', { name: 'Resume' }).click();
  await expectReady(page, 'acme');
  await expect(row.getByText("Its database can't be read")).toHaveCount(0);
});

test('says when Strapi does not answer, and goes on when it is back', async ({ page }) => {
  await openAsRoot(page);
  await expectReady(page, 'acme');
  const notice = page.getByText("Strapi isn't answering");
  await expect(notice).toHaveCount(0);

  await page.route('**/strapi-tenanted/tenants', (route) => route.abort());
  await tenantRow(page, 'acme').getByRole('button', { name: 'Pause' }).click();
  await expect(notice).toBeVisible();
  await page.unroute('**/strapi-tenanted/tenants');
  await expect(tenantRow(page, 'acme').getByText('Paused')).toBeVisible();
  await expect(notice).toHaveCount(0);

  await page.route('**/strapi-tenanted/tenants/acme/resume', (route) => route.abort());
  await tenantRow(page, 'acme').getByRole('button', { name: 'Resume' }).click();
  await expect(page.getByText("Strapi couldn't finish this")).toBeVisible();
  await page.unroute('**/strapi-tenanted/tenants/acme/resume');
  await tenantRow(page, 'acme').getByRole('button', { name: 'Resume' }).click();
  await expectReady(page, 'acme');
});

test('says what is wrong while another tenant is still busy', async ({ page }) => {
  const tenant = { associatedHostnames: [], status: 'ready', error: null };
  const data = [
    { ...tenant, id: 'acme', hostname: 'acme.localhost', isUpdating: true },
    { ...tenant, id: 'hooli', hostname: 'hooli.localhost' },
  ];
  await page.route('**/strapi-tenanted/tenants', (route) => route.fulfill({ json: { data } }));
  const problem = "Its database can't be read";
  await page.route('**/strapi-tenanted/problems', (route) =>
    route.fulfill({ json: { data: [{ id: 'hooli', problem }] } })
  );
  await openAsRoot(page);
  await expect(tenantRow(page, 'acme').getByText('Updating after a change')).toBeVisible();
  await expect(tenantRow(page, 'hooli').getByText('Not working')).toBeVisible();
  await expect(tenantRow(page, 'hooli').getByText(problem)).toBeVisible();
});

test('says which tenant does not work', async ({ page }) => {
  await withRoot((connection) => connection.query('DROP TABLE `e2e-hooli`.strapi_database_schema'));
  await openAsRoot(page);
  const row = tenantRow(page, 'hooli');
  await expect(row.getByText('Not working')).toBeVisible();
  await expect(row.getByText(/^Its database can't be read/)).toBeVisible();
  await expect(row.getByRole('button', { name: 'Delete' })).toBeInViewport();
  await expect(page.getByText('Not working')).toHaveCount(1);
});
