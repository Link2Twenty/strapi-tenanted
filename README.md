# Strapi Tenanted

> [!WARNING]
> **This plugin hasn't been tested in real projects yet.** It has automated tests, but nobody has used it with real customers. Please try it, just not with anything you can't lose, and [tell us how it went](https://github.com/Link2Twenty/strapi-tenanted/issues). That helps when everything worked, too.

Serve many customers ("tenants") from one Strapi 5 app. Each one has a database, files and an admin panel of their own, and you only have one app to update.

![The Tenants page, with customers that are ready, paused and deleted](https://raw.githubusercontent.com/Link2Twenty/strapi-tenanted/refs/heads/main/website/src/assets/screenshots/tenants-light.webp)

- **Add a tenant without a restart**, from the admin panel or with an [API](https://link2twenty.github.io/strapi-tenanted/docs/development/http-api/). The plugin creates the database and its user.
- **Manage them in one place.** A root user can open any tenant's admin panel, and pause, delete and restore tenants.
- **Keep your code the same.** The hostname of a request decides which tenant it's for, so controllers and services don't need to know about tenants.
- **No query without a tenant.** If the plugin can't tell who a query is for, it refuses it. It never falls back to another database.

## Get started

```bash
npm install strapi-tenanted
npx strapi-tenanted init
```

The second command prepares your database server, saves the settings in `.env` and creates the first user. You need Strapi `5.68.0` or later, and MySQL or Postgres 14 or later. The free version of Strapi is enough. Paid features aren't supported.

**[Getting started](https://link2twenty.github.io/strapi-tenanted/docs/getting-started/)** takes you to your first tenant.

To try it without a project of your own, you need Node.js 24, or 22.18 or later, and Docker:

```bash
git clone https://github.com/Link2Twenty/strapi-tenanted.git
cd strapi-tenanted
npm install
npm run dev
```

This starts a small Strapi app with two tenants. [Running it locally](https://link2twenty.github.io/strapi-tenanted/docs/development/local-setup/) has the addresses and passwords.

## Before you rely on it

[What to know first](https://link2twenty.github.io/strapi-tenanted/docs/limitations/) explains these, and what you can do about them:

- **Other plugins can mix tenants up**, for example if they keep data in memory.
- **A tenant's admins are Strapi super admins.** The plugin limits what they can reach, but some things are up to you.
- **It replaces parts of Strapi that aren't meant to be replaced**, so a Strapi update can break it.

## Documentation

Everything is on [the website](https://link2twenty.github.io/strapi-tenanted/docs/getting-started/). These pages answer the most common questions:

- [Creating tenants](https://link2twenty.github.io/strapi-tenanted/docs/creating-tenants/)
- [Working with tenants in code](https://link2twenty.github.io/strapi-tenanted/docs/your-code/)
- [Moving an existing customer](https://link2twenty.github.io/strapi-tenanted/docs/moving-customers/)
- [Running it in production](https://link2twenty.github.io/strapi-tenanted/docs/running-it/)
- [How it works](https://link2twenty.github.io/strapi-tenanted/docs/development/how-it-works/)

The [changelog](CHANGELOG.md) says what is new in each version.

## Contributing

Bug reports, questions and pull requests are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) explains how to start.

Please report security problems [privately](SECURITY.md).

## Licence

[MIT](LICENSE)
