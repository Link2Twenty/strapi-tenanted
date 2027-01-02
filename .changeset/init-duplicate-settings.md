---
'strapi-tenanted': patch
---

`strapi-tenanted init` works with a `.env` file that has the same setting twice. Before, it only replaced the first one, while Strapi uses the last one, so Strapi went on with the old database.
