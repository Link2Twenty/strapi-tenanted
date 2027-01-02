---
'strapi-tenanted': patch
---

With Strapi's default storage, a tenant can be tried again after your `uploads.setUp` function failed. Before, every next attempt said that the folder already exists, also for a new tenant with the same ID.
