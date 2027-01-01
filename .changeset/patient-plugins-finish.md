---
strapi-tenanted: minor
---

`backgroundWork` can allow a whole plugin, such as `{ 'plugin::my-plugin': true }`. Before, you had to find out which methods of its services do the work, and work that it started in another way couldn't be allowed. When a plugin is refused, the error now usually names it, and has the line to add.
