# Contributing

You don't have to write code to help. Trying the plugin in your own project and [telling us how it went](https://github.com/Link2Twenty/strapi-tenanted/issues) is just as useful. For a bug, include your versions of Strapi, Node.js and the database, and the steps to see it. Report security problems [privately](SECURITY.md).

## Change something

You need Node.js 24, or 22.18 or later, and Docker.

```bash
npm install
npm run dev
```

This starts the playground, a small Strapi app with the plugin and two tenants. Then:

1. For anything big, open an issue first, so that you don't do work that doesn't fit.
2. Make your change, with a test that fails without it.
3. Run `npx changeset` if people who use the plugin will notice the change. It asks what kind of change it is, and for a line for the [changelog](CHANGELOG.md). Commit the file that it makes.
4. Run `npm run check`. Stop `npm run dev` first, because they use the same files.
5. Open a pull request. GitHub runs all tests again, also in a browser and with Node.js 24.

If you change what the plugin does, change the docs as well. They are in `website/src/content/docs`.

## Find your way around

- [Running it locally](https://link2twenty.github.io/strapi-tenanted/docs/development/local-setup/): the playground's users, and how to reset it.
- [How it works](https://link2twenty.github.io/strapi-tenanted/docs/development/how-it-works/): what each part does, and the rules that keep tenants apart.
- [Making changes](https://link2twenty.github.io/strapi-tenanted/docs/development/making-changes/): where things are, how to run single tests, and how to change the website.
