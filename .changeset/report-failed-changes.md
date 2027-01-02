---
'strapi-tenanted': minor
---

If your app's `bootstrap` fails after you changed a tenant, the **Tenants** page and the health check say so, and **Try again** runs it again. The tenant keeps running. Before, this was only in the log. The API has `isUpdating`, which says whether a tenant is still being updated after a change.
