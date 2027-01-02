# Changelog

Notable changes to this plugin, newest first.

## 0.4.0

### Minor Changes

- 0bd767b: Strapi doesn't start any more with a setting for the plugin that doesn't exist, and the error lists the ones that do. Before, a misspelled one did nothing, such as `seperateMemory`, and you could only find out by noticing that tenants weren't kept apart. If Strapi stops with this error after you update, correct or remove that line in `config/plugins`.
- 645c435: If your app's `bootstrap` fails after you changed a tenant, the **Tenants** page and the health check say so, and **Try again** runs it again. The tenant keeps running. Before, this was only in the log. The API has `isUpdating`, which says whether a tenant is still being updated after a change.
- da2b384: On the **Tenants** page, an error in a form is shown at the field that it is about, which also gets the focus. Any other error is next to the buttons. Before, it was at the end of the form, where you often had to scroll to find it. The API has the name of the field in `details.field`.

### Patch Changes

- c6b8dba: `strapi-tenanted init` works with a `.env` file that has the same setting twice. Before, it only replaced the first one, while Strapi uses the last one, so Strapi went on with the old database.
- 5dacafb: The dialogs on the **Tenants** page don't close any more when you click next to them, or while they are saving. Before, that could lose the link for the first admin user, which is only shown once. There is also a button to copy it.
- 4263f0d: Two changes to the same tenant at the same time are both kept. Before, changing only the settings could bring back the hostnames from just before someone else changed them, and two changes to the settings could undo each other. If two of them change the connection, the second one now gets a `409`.
- 9aefd23: With Strapi's default storage, a tenant can be tried again after your `uploads.setUp` function failed. Before, every next attempt said that the folder already exists, also for a new tenant with the same ID.
- d5dedfc: The **Tenants** page is easier to rely on:

  - All buttons stay in view with long hostnames and on narrow screens. On a phone, what there is about a tenant is below each other.
  - It looks for problems again after each change, so "Not working" goes away when it's over.
  - It says when Strapi doesn't answer, and goes on when it's back.
  - The question before you delete a tenant has the number of days from `keepDeletedForDays`. The API has it in `meta` of the list.
  - Screen readers say which tenant a button is for.

- 080da37: If the settings of one tenant can't be decrypted, such as after the encryption key changed, the **Tenants** page and the health check still work, and say which tenant it is and what to check. Before, both of them failed for every tenant.

## 0.3.0

### Minor Changes

- 3193dad: `npx strapi-tenanted init` sets a project up. It creates the control database and the two database users, saves the settings in `.env` and lets you create the root user. Nothing has to be added to `config/plugins` any more, because the plugin reads those settings from the environment.
- 11de6fb: `backgroundWork` can allow a whole plugin, such as `{ 'plugin::my-plugin': true }`. Before, you had to find out which methods of its services do the work, and work that it started in another way couldn't be allowed. When a plugin is refused, the error now usually names it, and has the line to add.
- df10c50: You can turn a plugin off for one tenant, on the **Tenants** page or with `plugins` in their `config`. Its API, permissions, scheduled jobs and listeners then stop for that tenant, and its content is kept. Put `strapi-tenanted` first in `config/plugins`, because a plugin that starts earlier can't be turned off. The API lists the ones that are off in `disabledPlugins`.

### Patch Changes

- 7f68c30: If a server stops while it's setting a tenant up, such as after a crash, you can try again after one minute instead of 15. The process that was preparing the tenant's database now stops with its server, so it can't get in the way of the next attempt.

## 0.2.0

### Minor Changes

- d782f18: The **Tenants** page shows when the server that was setting a tenant up has stopped, with a button to try again. Before, it said "Setting up" forever, and hid the problems of other tenants in the meantime. The API has this in `isInterrupted`. As before, it takes 15 minutes to notice.

### Patch Changes

- 765e467: A tenant no longer gets stuck in `provisioning` if the database goes down while it's being set up, such as when a replica takes over from a MySQL server that crashed. It becomes `failed` as soon as the database is back, so you can try again straight away. Before, that took 15 minutes. A tenant that was already done becomes `ready`, and not `failed`.

## 0.1.1

### Patch Changes

- 97eb887: Strapi doesn't start without `secrets.encryptionKey` in `config/admin`, and says how to set it. Before, creating a tenant without a key left a database behind, and trying again after adding the key failed.
- 7e54dc1: A tenant's admin gets a clear message when a webhook, or a file from a URL, uses an address that Strapi can't reach. Before, it only said `fetch failed`.
- 953cace: During development, the log says which hostname to open if you use one that no tenant has, such as `localhost`.
- 9ff8b05: Running `strapi-tenanted` outside a Strapi project now says where to run it, instead of crashing. `strapi-tenanted --help` works in any folder.
- 6ba97f6: When there is no root user yet, the start message shows the command that creates one. Before, it sent you to a page that this plugin turns off.

## 0.1.0

The first release. Nobody has used it with real customers yet, so read [What to know first](https://link2twenty.github.io/strapi-tenanted/docs/limitations/) before you do.

It needs Strapi 5.68.0 or later, and MySQL or Postgres 14 or later.

- **Tenants.** Each one has a database, files, an admin panel and an API on their own hostname, all from one Strapi app.
- **A Tenants page and an HTTP API** to create, change, pause, delete and restore tenants without a restart. An AI assistant can do most of it through Strapi's MCP server.
- **A root user** who can open the admin panel of every tenant.
- **Isolation.** Sign-ins, webhooks, scheduled jobs, login limits and uploads are separate for each tenant. A query that doesn't belong to a tenant is refused.
- **Settings of their own**, such as an email account, and a database on another server for tenants who need one.
- **Moving in.** An existing customer can keep their database, files, API tokens and website users.
- **`strapi-tenanted migrate`**, which updates every tenant's database after a deploy.
