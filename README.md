# Strapi Tenanted

> [!WARNING]
> **This plugin hasn't been tested in real projects yet.** It has automated tests, but nobody has used it with real customers. Please try it, just not with anything you can't lose, and [tell us how it went](https://github.com/Link2Twenty/strapi-tenanted/issues). That helps when everything worked, too.

Serves many customers ("tenants") from one Strapi 5 app, with a separate database and separate files for each one. The hostname of a request decides which tenant it is for.

- **New tenants through an API**, without a restart. The plugin creates the database and its user, and sets them up.
- **A root user above the tenants**, who manages them and can sign in to any of them.
- **Pausing and deleting.** Deleted tenants can be restored for 30 days, with their database and files.
- **Your own code stays the same.** Controllers and services don't need to know about tenants.

Strapi is [building multi-tenancy](https://feedback.strapi.io/developer-experience/p/multi-tenancy) for its Enterprise edition, with all tenants in one database. This plugin gives each tenant a database of their own, and works with the free version. Paid features, such as releases, aren't supported.

**This is a proof of concept.** Read [what is missing](#what-is-missing) before you use it for anything real.

## How it works

Strapi builds every query from `strapi.db.connection`. The plugin replaces that with a stand-in that looks up the current tenant's connection each time it is used. The current tenant follows the request through all of Strapi's code.

The database in `config/database` becomes the **control database**. It holds the root user and the list of tenants, but none of their data. Requests to a **control hostname** use it, and get a normal Strapi admin panel with a **Tenants** page.

These would still mix tenants up, so the plugin deals with each one:

| What                    | The problem                                                                                                       | What the plugin does                                                                                              |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Logins                  | With one shared secret, user 5's token at one tenant works for user 5 at another                                  | Gives each tenant its own secrets, worked out from yours                                                          |
| Sessions                | Strapi signs their cookies with the same keys, so one from a tenant works at the others                           | Signs them with different keys for each tenant                                                                    |
| Login limits            | Strapi counts attempts in one list, so attempts at one tenant lock people out of the others                       | Counts them for each tenant                                                                                       |
| First admin user        | The first visitor of an empty admin panel becomes its super admin                                                 | Turns that page off                                                                                               |
| Webhooks                | Strapi keeps one list in memory, so a tenant's content goes to everyone's URLs                                    | Reads the tenant's webhooks from its database for each event                                                      |
| Cron jobs               | They run without a request, and on every server                                                                   | Runs jobs from startup [once for every tenant](#scheduled-jobs)                                                   |
| Links                   | Emails and redirects use the one address in the config                                                            | Gives each tenant links with their own hostname                                                                   |
| Uploads                 | Every file is in the same folder or bucket                                                                        | Gives each tenant their own folder, or their own bucket with any upload provider                                  |
| Public folder           | Every hostname serves the same files                                                                              | Looks in the tenant's own public folder first                                                                     |
| Outdated databases      | A tenant's tables might not match the app yet                                                                     | Answers with a 503 until the tenant is migrated                                                                   |
| Settings                | Every tenant uses the same config folder                                                                          | Lets a tenant have [settings of their own](#settings-of-their-own)                                                |
| Diagnostics             | Strapi shows admins most of your config folder                                                                    | Only shows it on a control hostname                                                                               |
| Addresses from a tenant | Their admins choose where webhooks, sign-in providers and files from a URL lead, which can be inside your network | [Only lets those reach public addresses](#what-a-tenants-admin-can-do)                                            |
| Database settings       | Code that connects by itself, such as for a backup, finds the control database                                    | Gives it the current tenant's settings                                                                            |
| Services                | Strapi creates each one once, so it can keep a setting of the tenant that used it first                           | Creates them without a tenant. Plugins can also get [separate memory](#plugins-that-remember-things) for each one |
| Background work         | A timer or queue keeps the tenant of the request that happened to start it                                        | Refuses to use a tenant after its request is over                                                                 |
| Data transfer           | Lifecycle hooks stop for everyone while one tenant is connected                                                   | [Turns it off](#moving-content-with-strapis-own-commands), except in a process for one tenant                     |
| Everything else         | Some code might not know which tenant it is for                                                                   | Refuses the query. It never falls back to another database                                                        |

## Setting it up

You need Strapi `5.68.0` or later, and MySQL or Postgres 14 or later. Every tenant shares the same content types and code.

1. **Create the control database and a user that can create tenants.** In MySQL, the second user can only use names that start with `tenant-`:

   ```sql
   CREATE DATABASE control CHARACTER SET utf8mb4;
   CREATE USER 'control'@'%' IDENTIFIED BY 'a-strong-password';
   GRANT ALL PRIVILEGES ON `control`.* TO 'control'@'%';

   CREATE USER 'provisioner'@'%' IDENTIFIED BY 'another-strong-password';
   GRANT CREATE USER ON *.* TO 'provisioner'@'%';
   GRANT ALL PRIVILEGES ON `tenant-%`.* TO 'provisioner'@'%' WITH GRANT OPTION;
   ```

   In Postgres, the names can't be limited:

   ```sql
   CREATE ROLE control LOGIN PASSWORD 'a-strong-password';
   GRANT control TO CURRENT_USER;
   CREATE DATABASE control OWNER control;
   REVOKE CONNECT ON DATABASE control FROM PUBLIC;

   CREATE ROLE provisioner LOGIN PASSWORD 'another-strong-password' CREATEDB CREATEROLE;
   GRANT CONNECT ON DATABASE control TO provisioner;
   ```

   In both, the second user may also be able to change and delete other users on the server, so don't share the server with unrelated apps.

2. **Turn the plugin on** in `config/plugins.ts`:

   ```typescript
   export default ({ env }) => ({
     'strapi-tenanted': {
       enabled: true,
       config: {
         controlHostnames: ['root.example.com'],
         // Optional, for other servers in your network
         internalKey: env('TENANT_KEY'),
         provisioning: {
           // Added to the settings in config/database, so only list what is different
           connection: { user: 'provisioner', password: env('PROVISIONER_PASSWORD') },
           databasePrefix: 'tenant-',
           // How long setting up one tenant can take
           maxMinutes: 10,
         },
         // Connections per tenant, for each Strapi process
         pool: { min: 0, max: 5 },
         // Connections of all tenants together, for each Strapi process
         maxConnections: 100,
         // How long a root user stays signed in to a tenant that they opened
         rootSessionHours: 4,
         // How long a deleted tenant can be restored
         keepDeletedForDays: 30,
         // Hosts in your network that tenants' webhooks and sign-in providers can use
         allowedPrivateHosts: ['website'],
       },
     },
   });
   ```

3. **Set an encryption key** at `secrets.encryptionKey` in `config/admin.ts`, if your project doesn't have one. Tenants' database passwords are encrypted with it. If you lose the key, you lose access to their databases.

4. **Choose [where files go](#files).** This works without any settings if you use Strapi's default storage.

5. **Create the root user**, after building the project:

   ```bash
   STRAPI_TENANT=control npx strapi admin:create-user
   ```

6. **Point the [hostnames](#hostnames) at Strapi**, and set `url` in `config/server` to the public address of the control hostname, such as `https://root.example.com`. Links to tenants use its protocol and port.

Anyone who can sign in on the control hostname can reach every tenant, so only allow your own network or VPN to open it.

If other containers call Strapi directly, read [From inside your network](#from-inside-your-network).

If Strapi is behind a proxy, the proxy has to pass on the original `Host` header. If it sends `X-Forwarded-Host` instead, set `server.proxy.koa` to `true`, and make sure that visitors can't reach Strapi without going through the proxy.

If MySQL is on another machine, set `ssl` in `config/database`. Recent versions of `mysql2` refuse to sign in with a password over an unencrypted connection unless you allow it.

With Postgres, `config/database` can also have a `connectionString`, such as from `DATABASE_URL`. A tenant's own settings replace the ones in it.

### After each deploy

Migrate the tenants before you start the new version:

```bash
npx strapi-tenanted migrate
npx strapi-tenanted migrate acme globex --concurrency 2
```

This includes paused tenants, but not deleted ones. If someone restores a deleted tenant later, it is migrated then.

## Hostnames

A tenant has one address for their Strapi, and can have others that belong to them:

| Field                 | Example            | What it is for                                                                                                                           |
| --------------------- | ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `hostname`            | `cms.acme.com`     | Where their Strapi is: the admin panel, the API and uploads. Links use it                                                                |
| `associatedHostnames` | `["app.acme.com"]` | Only for looking the tenant up, such as when their website [asks for content](#from-inside-your-network). Strapi doesn't answer on these |

You can [change them](#creating-tenants-with-the-api) while the tenant is running. A new `hostname` works straight away, and the old one stops working. With several servers, the others can take up to ten seconds. People have to sign in again on a new one, because browsers keep a session for each hostname. A new hostname also needs a DNS record and a certificate.

Links to Strapi in emails, such as for resetting an admin's password, always use the tenant's `hostname`. The plugin doesn't know what the associated hostnames are for, so your app decides what to do with them. In these two examples, they are the tenant's website:

**Links to the website in emails.** For website users, Strapi keeps the address of the page for choosing a new password in a setting of the Users & Permissions plugin. Each tenant has their own, so you can set it by hand, or in `bootstrap` in `src/index.ts`. That runs when a tenant is created, migrated or gets other hostnames:

```typescript
const setWebsiteLinks = async (strapi, [hostname]: string[]) => {
  if (!hostname) return;
  const settings = strapi.store({ type: 'plugin', name: 'users-permissions', key: 'advanced' });
  await settings.set({
    value: {
      ...(await settings.get()),
      email_reset_password: `https://${hostname}/reset-password`,
    },
  });
};

export default {
  async bootstrap({ strapi }) {
    const tenant = strapi.service('plugin::strapi-tenanted.tenancy').current();
    if (tenant) await setWebsiteLinks(strapi, tenant.associatedHostnames);
  },
};
```

**Requests from the browser.** By default, Strapi allows any website to use its API from the browser. To allow only the tenant's associated hostnames, replace `'strapi::cors'` in `config/middlewares.ts` with this:

```typescript
const cors = {
  name: 'strapi::cors',
  config: {
    origin() {
      const tenant = strapi.service('plugin::strapi-tenanted.tenancy').current();
      return (tenant?.associatedHostnames ?? []).map((hostname) => `https://${hostname}`);
    },
  },
};
```

## Files

Tenants never share a place for their files. A new tenant's folder or bucket is created along with the database.

### On disk

With Strapi's default storage, each tenant has a whole public folder:

```
tenants/
  acme/public/uploads/      # Acme's media library
  acme/public/robots.txt    # Only on Acme's hostnames
  acme/public/favicon.ico   # Instead of the app's own icon
  globex/public/uploads/
public/                     # Comes with the app, and is served on every hostname
```

A tenant's hostname serves files from their own folder first. If a file isn't there, it serves the one in the app's `public` folder, except for uploads, which only ever come from the tenant's own folder.

Set `uploads.directory` to keep the folders somewhere else, such as on a disk of their own. It can't be inside `public`. If you have several servers, they all need the same disk, so S3 is usually easier.

### In S3, or with any other upload provider

Set the provider up in the upload plugin's config like in any Strapi project. Then say what is different for each tenant. This gives each one a private bucket with Strapi's own S3 provider:

```typescript
import {
  CreateBucketCommand,
  DeleteBucketCommand,
  DeleteObjectsCommand,
  HeadBucketCommand,
  ListObjectsV2Command,
  S3Client,
} from '@aws-sdk/client-s3';

// Creating a bucket that you already have can succeed without doing anything, so check first. A new
// tenant must not get files that were left behind.
const createBucket = async (client: S3Client, Bucket: string) => {
  try {
    await client.send(new HeadBucketCommand({ Bucket }));
  } catch (error) {
    if (error.name !== 'NotFound') throw error;
    await client.send(new CreateBucketCommand({ Bucket }));
    return;
  }
  throw new Error(`The bucket ${Bucket} already exists`);
};

// Removes a bucket with everything in it. It can run again if it stopped halfway.
const deleteBucket = async (client: S3Client, Bucket: string) => {
  try {
    // A bucket has to be empty first, and S3 lists up to 1000 files at a time
    for (;;) {
      const { Contents = [] } = await client.send(new ListObjectsV2Command({ Bucket }));
      if (Contents.length === 0) break;
      const Objects = Contents.map(({ Key }) => ({ Key }));
      const { Errors = [] } = await client.send(
        new DeleteObjectsCommand({ Bucket, Delete: { Objects } })
      );
      if (Errors.length > 0) throw new Error(`Could not delete ${Errors[0].Key}`);
    }
    await client.send(new DeleteBucketCommand({ Bucket }));
  } catch (error) {
    if (error.name !== 'NoSuchBucket') throw error;
  }
};

export default ({ env }) => ({
  upload: {
    config: {
      provider: 'aws-s3',
      providerOptions: {
        s3Options: {
          region: 'eu-west-2',
          // Strapi signs the URLs of private files. This bucket is for the control hostname.
          params: { ACL: 'private', Bucket: 'my-app-control' },
        },
      },
    },
  },
  'strapi-tenanted': {
    enabled: true,
    config: {
      // ...
      uploads: {
        // Gets the providerOptions from above, and returns the ones for this tenant
        providerOptions: ({ id, storage }, { s3Options }) => ({
          s3Options: {
            ...s3Options,
            params: { ...s3Options.params, Bucket: storage?.bucket ?? `my-app-${id}` },
          },
        }),
        // Runs once for each new tenant. Leave it out if you create buckets yourself.
        async setUp({ storage }, { s3Options }) {
          if (storage?.bucket) return;
          await createBucket(new S3Client(s3Options), s3Options.params.Bucket);
        },
        // Runs when a deleted tenant is removed for good
        async tearDown({ storage }, { s3Options }) {
          if (storage?.bucket) return;
          await deleteBucket(new S3Client(s3Options), s3Options.params.Bucket);
        },
      },
    },
  },
});
```

- **`storage`** is whatever you sent when you [created the tenant](#creating-tenants-with-the-api), such as the bucket that a customer already has, or credentials of their own.
- **Without `tearDown`**, the files of a deleted tenant stay in its storage, and the server log says so. It has to be able to run twice, in case it stops halfway.
- **If you turned on versioning** for the buckets, `tearDown` also has to delete the old versions, or S3 won't delete the bucket.
- **Without `providerOptions`, Strapi doesn't start** if you use another provider than the default one, because every tenant would share one bucket.
- **To use folders in one bucket instead**, return `{ ...options, rootPath: id }`. That keeps the files apart, but the same credentials can read all of them.
- **To show previews of private files in the admin panel**, allow the buckets' addresses in `strapi::security` in `config/middlewares.ts`, for example with `https://*.s3.eu-west-2.amazonaws.com`.

The plugin creates one instance of your provider for each tenant, so providers don't need to know about tenants. It has been tested with Strapi's local and S3 providers.

## From inside your network

Another container, such as your website, can reach Strapi at an address like `http://strapi:1337` without leaving the network. That address says nothing about the tenant, and `fetch` ignores a `Host` header that you set yourself. So name the tenant in a header instead:

| Header                 | Value                                                                                                                |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `X-Strapi-Tenant`      | The tenant's id, or `control` for the control database                                                               |
| `X-Strapi-Tenant-Host` | The tenant's `hostname` or one of their `associatedHostnames`, with or without a port. Use this one or the one above |
| `X-Strapi-Tenant-Key`  | The `internalKey` from the plugin's config                                                                           |

To turn it on, set `internalKey` in the plugin's config to a random secret with at least 32 characters, such as from `openssl rand -hex 32`. This also needs `url` in `config/server`, because the address inside the network is no use in links.

This is a helper for a Next.js website that has a hostname for each customer:

```typescript
import { headers } from 'next/headers';

// Only for code that runs on the server. The key must not reach the browser.
export const fetchFromStrapi = async (path: string, init: RequestInit = {}) => {
  const requestHeaders = new Headers(init.headers);
  requestHeaders.set('X-Strapi-Tenant-Host', (await headers()).get('host') ?? '');
  requestHeaders.set('X-Strapi-Tenant-Key', process.env.TENANT_KEY!);

  // STRAPI_URL is http://strapi:1337
  return fetch(`${process.env.STRAPI_URL}${path}`, { ...init, headers: requestHeaders });
};
```

- **The visitor's hostname has to be in the tenant's `associatedHostnames`** for this.
- **A visitor's hostname never leads to the control database.** Visitors can send any `Host` they like, so only `X-Strapi-Tenant` can do that. Never fill that header with something that came from a visitor.
- **Every tenant has the same URL here, so be careful with caches.** Next.js includes the headers in the key of its `fetch` cache, and Strapi's answers have a `Vary` header for other caches. If you cache something yourself, for example with `unstable_cache` or in Redis, add the tenant to the key.
- **The key only chooses the tenant.** Requests still need an API token or a user, like they do on a hostname. Without the right key, a request that names a tenant gets a `403`.
- **Images in the browser** need a public address, because browsers can't send the key. The same goes for Next.js's image optimizer, which doesn't send any headers. Files in S3 already have an address of their own.

**Code that runs in Strapi itself doesn't need any of this.** If a plugin calls the server that it runs in, such as `http://127.0.0.1:1337` to download an image, it reaches the tenant that it is working for. Before Node.js 22.12, this only works for `fetch`.

## Creating tenants with the API

Sign in on the control hostname and create an API token under **Settings** -> **API Tokens**. Choose **Custom**, and allow the actions you need under this plugin's name. These requests only work on the control hostname, or [from inside your network](#from-inside-your-network) with `X-Strapi-Tenant: control`.

```bash
curl https://root.example.com/api/strapi-tenanted/tenants \
  -H "Authorization: Bearer $API_TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{
    "id": "acme",
    "hostname": "cms.acme.com",
    "associatedHostnames": ["app.acme.com"],
    "admin": { "email": "ann@acme.com", "firstname": "Ann", "lastname": "Lee" }
  }'
```

The answer comes straight away, with the status `202`:

```json
{
  "data": {
    "id": "acme",
    "hostname": "cms.acme.com",
    "associatedHostnames": ["app.acme.com"],
    "status": "provisioning",
    "error": null,
    "isUnused": true,
    "purgeAt": null,
    "configPaths": [],
    "createdAt": "2026-12-30T20:00:00.000Z",
    "registrationUrl": "https://cms.acme.com/admin/auth/register?registrationToken=..."
  }
}
```

Setting a tenant up takes a few seconds. Ask for the tenant until its `status` is `ready` or `failed`.

| Request                                         | What it does                                                                                                                       |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/strapi-tenanted/tenants`              | Lists the tenants                                                                                                                  |
| `GET /api/strapi-tenanted/tenants/:id`          | Shows one tenant, with its `status` and `error`                                                                                    |
| `POST /api/strapi-tenanted/tenants`             | Creates a tenant                                                                                                                   |
| `PUT /api/strapi-tenanted/tenants/:id`          | Changes `hostname`, `associatedHostnames`, `config` or [`connection`](#databases-on-other-servers). A list replaces the whole list |
| `POST /api/strapi-tenanted/tenants/:id/retry`   | Continues with a tenant that failed or was interrupted                                                                             |
| `POST /api/strapi-tenanted/tenants/:id/pause`   | [Pauses](#pausing-and-deleting-tenants) a tenant                                                                                   |
| `POST /api/strapi-tenanted/tenants/:id/resume`  | Starts a paused tenant again                                                                                                       |
| `DELETE /api/strapi-tenanted/tenants/:id`       | Deletes a tenant, but keeps everything for 30 days                                                                                 |
| `POST /api/strapi-tenanted/tenants/:id/restore` | Brings a deleted tenant back                                                                                                       |
| `GET /api/strapi-tenanted/health`               | Says [which tenants have a problem](#finding-problems)                                                                             |

| Field                 | Required | Notes                                                                                                                                                                             |
| --------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                  | Yes      | Up to 24 lowercase letters, numbers and hyphens. It can't be changed, because the database, files and token secrets depend on it.                                                 |
| `hostname`            | Yes      | [Where their Strapi is](#hostnames). Without the protocol or port                                                                                                                 |
| `associatedHostnames` | No       | [Others that belong to the tenant](#hostnames), only for looking them up                                                                                                          |
| `admin`               | No       | The [first admin user](#the-first-admin-user)                                                                                                                                     |
| `connection`          | No       | An existing database, for a customer who already has one or needs [a server of their own](#databases-on-other-servers): `host`, `port`, `database`, `user`, `password` and `ssl`. |
| `storage`             | No       | Settings for this tenant's files, which are passed on to [`uploads.providerOptions`](#in-s3-or-with-any-other-upload-provider). They are stored encrypted.                        |
| `config`              | No       | [Settings of their own](#settings-of-their-own). They are stored encrypted, and never sent back                                                                                   |

A request that isn't valid gets a `400`. An id, hostname or database that is taken gets a `409`, and so does a change that isn't possible, such as resuming a tenant that isn't paused.

Each tenant is set up by a second Strapi process that stops when it is done, so allow for its memory. At most two run at a time, and the rest wait. If one takes over `provisioning.maxMinutes`, it is stopped, and the tenant's `error` says what it was doing. Retrying continues from there. Raise the limit before you move a customer with a very large database.

### The first admin user

`admin` creates a super admin in the new tenant, from their `email`, `firstname` and `lastname`. There are two ways to give them a password:

- **Choose one for them** by also sending `password`. The account works as soon as the tenant is ready, and they only see Strapi's normal login page. The password needs at least 8 characters, with an uppercase letter, a lowercase letter and a number. It is never sent back, and only stored as a hash, so pass it on in a safe way and ask them to change it.
- **Let them choose** by leaving `password` out. The answer then has a `registrationUrl` for a page where they set one. It works once the tenant is ready, and is only in this answer.

Without `admin`, nobody can sign in except the root user, who can invite someone from the tenant's admin panel. If you send a `connection` and its database already has an admin user with that email, they stay as they are.

### Settings of their own

Tenants share your config folder. If one needs something else, send it as `config`, with the same sections as the folder:

```json
{
  "config": {
    "plugin::email": {
      "providerOptions": { "auth": { "user": "acme", "pass": "..." } },
      "settings": { "defaultFrom": "hello@acme.com" }
    },
    "shop": { "paymentKey": "..." }
  }
}
```

Your code reads these like any other setting, with `strapi.config.get('shop.paymentKey')`. For a tenant without one, that gives the value from `config/shop.ts`. **Code that reads `process.env` directly gets the same value for everyone**, so move those settings to the config folder.

- **To change them**, send only what should change to `PUT /api/strapi-tenanted/tenants/:id`. `null` goes back to the shared value. The tenant's `configPaths` say which settings it has, but nothing ever shows the values.
- **A section has to exist** in your config folder or belong to a plugin, so that a typing mistake doesn't go unnoticed.
- **Some settings can't be different**, because Strapi only reads them when it starts: `server`, `database`, `middlewares`, `plugins`, `features`, and everything in `admin` except `apiToken`, `forgotPassword`, `secrets` and `transfer`. For files, use `storage`. Other plugins can also read a setting only once, and then a tenant's own one has no effect, unless the plugin has [separate memory](#plugins-that-remember-things).
- **A tenant with email settings gets their own email provider**, which can be another package that your project has installed.
- **Some settings are refused**, because they would run a program or code on the server: `sendmail`, `path` and `args` for an email provider, and anything but placeholders in `admin.forgotPassword`.
- **Only let people and scripts create and change tenants if you would trust them with the server.** The plugin doesn't know which settings of other packages are dangerous.

## Moving an existing customer

Create the tenant with what the customer already has, and most people won't notice the move:

1. **Database**: send it as `connection`. Strapi brings its tables up to date.
2. **Files**: names don't change, so the addresses in the database stay the same. On disk, create the tenant and then copy the customer's `public/uploads` into `tenants/<id>/public/uploads`. In S3, send the name of their bucket as `storage`. Moving files from disk to S3 is a separate job, because that does change the addresses.
3. **Secrets**: send the ones from the customer's old `.env` as `config`:

| In their `.env`       | In `config`                           | Without it                                                                                                                     |
| --------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `API_TOKEN_SALT`      | `admin.apiToken.salt`                 | Their API tokens stop working, and so does a website that uses one                                                             |
| `JWT_SECRET`          | `plugin::users-permissions.jwtSecret` | Website visitors have to sign in again                                                                                         |
| `ENCRYPTION_KEY`      | `admin.secrets.encryptionKey`         | API tokens can't be shown again, and plugins such as strapi-identity can't read what they encrypted                            |
| `TRANSFER_TOKEN_SALT` | `admin.transfer.token.salt`           | Their transfer tokens stop working                                                                                             |
| `ADMIN_JWT_SECRET`    | Not possible                          | Admins have to sign in once. MFA from strapi-identity also needs to be set up again, but only if there was no `ENCRYPTION_KEY` |

If the customer already has the same `JWT_SECRET` as your shared config or as another tenant, leave it out. The API refuses it, because a visitor's token would work at both.

## Databases on other servers

A tenant can have a database on a server of their own. Create an empty one with a user there, and send it as `connection` with the new tenant:

```json
{
  "connection": {
    "host": "db.acme.com",
    "port": 3306,
    "database": "acme",
    "user": "acme",
    "password": "...",
    "ssl": true
  }
}
```

It has to be the same kind of database as in `config/database`, which is also where everything comes from that you leave out. Another server always needs its own `password`. `ssl` can be `true`, `false`, or an object with `ca`, `cert`, `key`, `verifyIdentity` and `rejectUnauthorized`.

Strapi itself and the control database are still shared. The control database has the encrypted connection, but none of the tenant's content. For files, send `storage`.

- **To change a password**, send only that to `PUT /api/strapi-tenanted/tenants/:id`, such as `{ "connection": { "password": "..." } }`. The plugin tries it first, and changes nothing if it doesn't work. The tenant keeps running. Other servers can take up to ten seconds to notice, so let the old password work a little longer if you can.
- **To move a tenant**, pause them, copy the whole database with `mysqldump` or `pg_dump`, send the new `connection`, and resume them. The plugin only accepts a copy of that tenant's own database, which it recognizes by the `strapi_tenanted_owner` table. **It leaves the old database where it is**, so remove that yourself.

## Pausing and deleting tenants

|                           | Paused            | Deleted                                      |
| ------------------------- | ----------------- | -------------------------------------------- |
| Site, API and admin panel | Answer with a 503 | Answer with a 404, as if it never existed    |
| Scheduled jobs            | Don't run         | Don't run                                    |
| Database and files        | Kept              | Kept for 30 days, then removed for good      |
| Id and hostnames          | Kept              | Kept for 30 days, then free for a new tenant |
| To undo it                | Resume            | Restore, until `purgeAt`                     |

Nobody is signed out by either one, so everything continues where it stopped. A tenant that was paused when it was deleted is still paused after you restore it. If the app was updated in the meantime, the tenant's status is `provisioning` for a few seconds while it is migrated.

Every server looks for tenants whose time is up once an hour. It then removes what the plugin created: the database, its user, the files, and the tenant's place in the list. **This can't be undone.** If something can't be removed, the tenant's `error` says why, and the plugin tries again after an hour.

- **What a customer brought isn't removed.** That goes for a database that was sent as `connection`, and for the old one of a tenant that you moved. For files with another upload provider, [`uploads.tearDown`](#in-s3-or-with-any-other-upload-provider) decides.
- **A tenant that has never worked** is removed straight away, because there is nothing to keep. Its `isUnused` is `true`. That lets you correct a mistake and use the id again.
- **With several servers**, the others can take up to ten seconds to notice that a tenant was paused or deleted.
- **Backups are up to you.** Removing a tenant doesn't change the ones you already have.

A new tenant can get the id of one that was removed. Nothing carries over, and the old tenant's logins don't work for the new one.

## The root user

The root user is a super admin in the control database. The **Tenants** page shows every tenant, creates, changes, pauses and deletes them, and has an **Open** button that signs the root user in to a tenant's admin panel.

In the tenant, they act as a user called **System Administrator**. Tenants can see that user, and what it changed. The server log says which root user signed in to which tenant, and who created, changed, paused or deleted one.

They stay signed in to a tenant for `rootSessionHours`, and then have to open it again. If you turn off, block or remove a root user, or take away their permission to sign in to tenants, they also have to leave every tenant that they had open, straight away. API tokens that they made in a tenant keep working, so look for those under **Settings** -> **API Tokens** in that tenant.

If a tenant requires MFA for every admin, such as with strapi-identity, that includes the root user. They can't open that tenant then.

To let someone manage tenants without being a super admin, give their role on the control hostname any of the plugin's permissions: **See tenants**, **Create tenants**, **Change hostnames, settings and connections**, **Sign in to tenants**, **Pause and resume tenants** and **Delete and restore tenants**. A tenant's own admins can't do any of this, whatever permissions they have.

## With an AI assistant

Strapi has an [MCP server](https://docs.strapi.io/cms/features/strapi-mcp-server) for AI assistants. If you turn it on with `mcp: { enabled: true }` in `config/server`, it is at `/mcp` on every hostname, and works for tenants without any other settings. An assistant needs an Admin token, and can only do what that token allows.

- **On a tenant's hostname**, with a token from the tenant's own admin panel, it works with their content and files, and nobody else's.
- **On a control hostname**, with a token of the root user, it can also manage tenants:

| Tool                       | Permission                                 | What it does                                                          |
| -------------------------- | ------------------------------------------ | --------------------------------------------------------------------- |
| `tenants_list`             | See tenants                                | Lists tenants, with a status filter and a search on ids and hostnames |
| `tenants_get`              | See tenants                                | Shows one tenant, and why setting it up failed                        |
| `tenants_check_health`     | See tenants                                | Finds the tenants that don't work                                     |
| `tenants_create`           | Create tenants                             | Creates a tenant, without a first admin user                          |
| `tenants_retry`            | Create tenants                             | Continues with a tenant that failed                                   |
| `tenants_update_hostnames` | Change hostnames, settings and connections | Changes the tenant's `hostname`, `associatedHostnames` or both        |
| `tenants_pause`            | Pause and resume tenants                   | Takes a tenant offline                                                |
| `tenants_resume`           | Pause and resume tenants                   | Starts a paused tenant again                                          |
| `tenants_restore`          | Delete and restore tenants                 | Brings a deleted tenant back                                          |

An assistant only sees the tools that its token has the permission for, so a token with just **See tenants** can't change anything. To connect Claude Code, for example:

```bash
claude mcp add strapi-tenants --transport http https://root.example.com/mcp \
  -H "Authorization: Bearer YOUR_ADMIN_TOKEN"
```

Some things are left out on purpose:

- **Deleting a tenant**, because it affects a whole customer. The root user does that on the **Tenants** page, or a script with the API.
- **Signing in to a tenant, and the link for its first admin user.** Whoever has one of those can get in, so they should not be in a conversation. Open the new tenant from the **Tenants** page and invite the first admin user there.
- **Passwords of databases, settings for files, and a tenant's own settings**, for the same reason. Use the API for a customer who already has a database or a bucket.

## What a tenant's admin can do

In most Strapi projects, a super admin is someone you trust with the server. Here, it can be anyone at a customer. The plugin deals with these:

- **Webhooks, sign-in providers and files from a URL only reach public addresses.** Otherwise a tenant could use your server to look around in your network. If they need something in it, such as your website's container, list its host in `allowedPrivateHosts`, without the port. Your own code can still reach everything. If you set `server.proxy`, your proxy has to refuse these addresses for webhooks and files from a URL.
- **`webhooks.defaultHeaders` from `config/server` are only sent for the control hostname**, because a tenant could read them at an address of their own.
- **Strapi's diagnostics are only for the root user**, because they have most of your config folder in them.
- **Strapi doesn't start with a `domain` for the admin panel's cookies**, because tenants could then use each other's sign-ins.

These are up to you:

- **Email.** With your email account, a tenant's admin can send any email to anyone, in your name. They can also see its server and user name, but not the password. Give tenants [an account of their own](#settings-of-their-own) if you don't want that.
- **Time and space.** Tenants share a processor core and a disk, and one of them can slow down or fill up the server for everyone. Give one that you don't trust [a process of their own](#running-it-for-many-tenants).
- **Your network.** Still block what Strapi doesn't need, such as your cloud's metadata address, `169.254.169.254`.

## Working with a tenant in code

Code that handles a request doesn't need anything, as long as it waits for its own work. Anywhere else, say which tenant it is for:

```typescript
const tenancy = strapi.service('plugin::strapi-tenanted.tenancy');

await tenancy.run('acme', () => strapi.documents('api::course.course').findMany());
// Every tenant that is not paused or deleted
await tenancy.runForEach(({ id }) => sendReport(id));
tenancy.current()?.id;
```

Set `STRAPI_TENANT` to limit a whole process to one tenant, or to `control`. Strapi's own commands need it to know which database to use:

```bash
STRAPI_TENANT=acme npx strapi admin:reset-user-password
```

`bootstrap` in `src/index.ts` runs for a tenant each time it is migrated or its hostnames or settings change, and for the control database each time Strapi starts. It doesn't run for tenants when Strapi starts.

### Moving content with Strapi's own commands

`strapi export` and `strapi import` work for one tenant at a time, with their content and files:

```bash
STRAPI_TENANT=acme npx strapi export --file acme
```

`strapi transfer` says that data transfer is not enabled. While a transfer is connected, Strapi stops running lifecycle hooks in the whole process, so every tenant would miss theirs, and get entries without the dates that they were created and updated. It works for a tenant with [a process of their own](#running-it-for-many-tenants).

### Work that goes on after a request

**A tenant can only be used until the request is over**, which is when your code is done and the answer has been sent. After that, databases, files and email give an error. This is on purpose. Take a queue that starts a timer the first time it is used: Node.js runs that timer as part of the first request forever, so without this, a job for Globex could end up in Acme's database.

Wait for the work, or use `bind` to tie it to the tenant that asked for it:

```typescript
const { bind } = strapi.service('plugin::strapi-tenanted.tenancy');

// In a queue. Bind each job, not the code that works through them
queue.push(bind(() => sendReminder(entry.documentId)));

// Without waiting for it
void bind(() => updateStatistics())();
```

A bound callback can run at any time. It doesn't take part in a transaction that is open where it is called.

**If a plugin doesn't wait for its own work**, you can't change its code. The log then has an error about it, which says where it comes from. List the method that does the work in `backgroundWork`, by service:

```typescript
'strapi-tenanted': {
  config: {
    // ...
    backgroundWork: { 'plugin::my-plugin.log': ['create'] },
  },
},
```

It can then finish for the tenant of the request that called it. **Don't list a method that works through a queue for everyone**, because it could use the wrong tenant.

### Plugins that remember things

Some plugins read something from the database once, such as their settings, and remember it. Every tenant then gets the settings of whichever one came first. List such a plugin in `separateMemory`, and each tenant gets services and controllers of their own:

```typescript
export default ({ env }) => ({
  // Put this one first, because it has to start before the plugins in the list
  'strapi-tenanted': {
    enabled: true,
    config: {
      // ...
      separateMemory: ['plugin::my-plugin'],
    },
  },
});
```

To find out if a plugin needs it, change one of its settings at one tenant, and look at another one straight away.

- **It also works for your own APIs**, such as `api::shop`.
- **A tenant's [own settings](#settings-of-their-own) then work** in plugins that only read them once.
- **It doesn't help if a plugin remembers things outside its services**, or prepares its services in `bootstrap`. So try it with two tenants before you rely on it.
- **It doesn't work for Strapi's own plugins.** This plugin already keeps tenants apart in those.
- **Each tenant has their own copy**, so it takes more memory if you have many tenants.

### Mistakes that nobody handles

Node.js normally stops the whole process for these, and with it every tenant. The plugin logs which tenant it was, and then:

- **After a rejected promise**, everything goes on.
- **After an error in a callback**, such as one of `setTimeout`, the server takes no new requests, finishes the ones that are open within 10 seconds, and stops with exit code 1. Node.js can't promise that everything still works after such an error.

**So whatever runs Strapi has to start it again**, for example with `restart: unless-stopped` in Docker Compose. With one server, every tenant is offline until Strapi has started. With two or more, a load balancer that skips a server that doesn't answer hides most of it. If the mistake happens again and again, pause the tenant from the log until it is fixed, or give them [a process of their own](#running-it-for-many-tenants).

### Scheduled jobs

Jobs that you add at startup, such as in `config/server`, run once for every tenant that isn't paused or deleted. That is also true with several servers. They agree in the control database on who does what, so they share the work.

- **A job doesn't start again for a tenant while its last run is still going.** If a server stops halfway, the job runs again at its next scheduled time, but not within a minute.
- **On each server, a job runs for one tenant at a time**, because some jobs, including Strapi's own, use variables that don't expect anything else. If yours doesn't, set `tenantsAtOnce`:

  ```typescript
  sendReports: { task: ({ strapi }) => sendReports(strapi), options: '0 6 * * *', tenantsAtOnce: 5 }
  ```

- **A job runs on one server only**, so it can't refresh something that each server keeps in memory.

## Running it for many tenants

**Database connections.** Each Strapi process opens up to `pool.max` connections for a tenant, and up to `maxConnections` for all tenants together. When they are all in use, tenants wait for each other and share them fairly, and the log says so. Set `max_connections` in MySQL or Postgres to more than all your processes can use together: `maxConnections` and Strapi's own pool for each one. Leave some for the processes that set up and migrate tenants. Postgres only allows 100 by default, so there you have to raise it or lower `maxConnections`.

**Busy tenants.** `pool.max` also keeps one tenant from using the whole server, because the rest of their requests wait for a connection. But all tenants in a process share one processor core, so a very busy one still slows the others down. You can give that tenant a process of its own, with the same code and settings:

```bash
STRAPI_TENANT=acme PORT=1338 npx strapi start
```

Then let your proxy send their `hostname` there. The process serves nobody else, and shares the scheduled jobs with the other servers. Requests from [inside your network](#from-inside-your-network) have to go there as well.

### Finding problems

- **The log** has the tenant in front of each line, such as `[acme] GET /api/courses (12 ms) 200`. If you log as JSON, it is also in `tenant`. Lines without one are about the control database or the whole server.
- **`GET /api/strapi-tenanted/health`** looks at the database of every tenant, and answers with a `503` if one of them doesn't work. It says which one, and why. Let your monitoring call it every minute or so, with an API token that only allows `health`. The **Tenants** page shows the same.
- **Keep Strapi's own `/_health` for load balancers.** It only says that the process is running, which is what they need. Otherwise a problem at one tenant would take the server away from the others.
- **Other paths without a hostname**, such as `/health` from a plugin, get a 404 when something calls them by IP address, like Kubernetes does. List them in `pathsWithoutTenant` to answer them for everyone: `pathsWithoutTenant: ['/health']`. They can't use a database.

## What is missing

- **A shared queue without `bind`** is only caught when the request that started it is over. A job for another tenant that runs before that still goes to the wrong database.
- **Strapi's experimental custom order** of entries, `unstableCustomOrder`, doesn't work with more than one tenant, because it keeps its settings in memory. Strapi refuses to start with it, except in [a process for one tenant](#running-it-for-many-tenants).
- **Paid features** of Strapi aren't supported. With several tenants, a scheduled release can be lost, or go out after it was cancelled.
- **Other plugins** have not been tested, except for GraphQL and [strapi-identity](https://link2twenty.github.io/strapi-identity/) 0.10.2 or later. Code that loses track of its tenant gets an error. A plugin that keeps data in memory can mix tenants up. [Separate memory](#plugins-that-remember-things) prevents that for many of them.

The plugin replaces parts of Strapi that are not meant to be replaced, such as `strapi.db.connection`. Run the tests before every Strapi update.

## Development

You need Node.js 22 or 24, and Docker for MySQL, Postgres and the S3 server. From the root of this repository, run:

```bash
npm install
npm run dev
```

This starts MySQL on port 3307 and the `playground` folder, a small Strapi app with the plugin installed. The first time, it also creates a root user and two tenants, which are ready a few seconds after Strapi has started. They all have the password `Password123!`.

| Admin panel                        | Email                      |
| ---------------------------------- | -------------------------- |
| http://root.localhost:1337/admin   | `root@example.com`         |
| http://acme.localhost:1337/admin   | `admin@acme.example.com`   |
| http://globex.localhost:1337/admin | `admin@globex.example.com` |

Browsers open `.localhost` addresses on your own machine. For other tools, set the `Host` header:

```bash
curl -H 'Host: acme.localhost' http://127.0.0.1:1337/api/courses
```

To try it with S3, set `UPLOAD_PROVIDER` to `aws-s3` in `playground/.env`, run `npm run playground:reset`, and start it again. Docker then also runs an S3 server, on port 9010.

Changes to the plugin rebuild it, migrate the tenants and restart Strapi. If you change a content type in the playground, tenants answer with a 503 until you run `npm run playground:migrate`.

| Command                    | What it does                                                                                           |
| -------------------------- | ------------------------------------------------------------------------------------------------------ |
| `npm run check`            | Checks formatting, lints, checks types, runs the unit and integration tests, and verifies the package. |
| `npm test`                 | Runs the unit tests, with SQLite databases.                                                            |
| `npm run test:integration` | Starts the playground with temporary databases, folders and buckets, and tests it over HTTP.           |
| `npm run test:e2e`         | Tests the playground's admin panel in Chromium.                                                        |
| `npm run playground:reset` | Deletes the playground's databases and files.                                                          |
| `npm run mysql:stop`       | Stops MySQL, Postgres and the S3 server.                                                               |

Stop `npm run dev` before running the integration or browser tests, because they use the same playground files.

GitHub runs all of these on every pull request. It also uses Node.js 24, and the oldest version of Strapi that the plugin supports if the playground has a newer one.

### Website

The website and its documentation are in the `website` folder. To see your changes as you make them, run `npm --prefix website install` once, then `npm run website`.

The docs pages are MDX files in `website/src/content/docs`. A new page also needs a line in `website/src/site.ts`, which sets the order of the menu.

If you change how a screen looks, run `npm run website:screenshots` to take the screenshots again. It uses the playground with temporary databases.

### Your own MySQL server

To use your own MySQL server, set `MYSQL_HOST`, `MYSQL_PORT` and `MYSQL_ROOT_PASSWORD`. The tests for a tenant with a server of their own still start one in Docker. The integration and browser tests create databases and users on it, and delete them again. Their names start with `e2e-`, or with `t` and six random characters.
