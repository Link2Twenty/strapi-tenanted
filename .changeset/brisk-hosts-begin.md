---
strapi-tenanted: minor
---

`npx strapi-tenanted init` sets a project up. It creates the control database and the two database users, saves the settings in `.env` and lets you create the root user. Nothing has to be added to `config/plugins` any more, because the plugin reads those settings from the environment.
