---
strapi-tenanted: patch
---

If a server stops while it's setting a tenant up, such as after a crash, you can try again after one minute instead of 15. The process that was preparing the tenant's database now stops with its server, so it can't get in the way of the next attempt.
