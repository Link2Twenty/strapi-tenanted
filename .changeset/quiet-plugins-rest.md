---
strapi-tenanted: minor
---

You can turn a plugin off for one tenant, on the **Tenants** page or with `plugins` in their `config`. Its API, permissions, scheduled jobs and listeners then stop for that tenant, and its content is kept. Put `strapi-tenanted` first in `config/plugins`, because a plugin that starts earlier can't be turned off. The API lists the ones that are off in `disabledPlugins`.
