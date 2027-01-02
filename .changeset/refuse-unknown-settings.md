---
'strapi-tenanted': minor
---

Strapi doesn't start any more with a setting for the plugin that doesn't exist, and the error lists the ones that do. Before, a misspelled one did nothing, such as `seperateMemory`, and you could only find out by noticing that tenants weren't kept apart. If Strapi stops with this error after you update, correct or remove that line in `config/plugins`.
