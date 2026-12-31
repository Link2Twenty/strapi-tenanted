---
strapi-tenanted: patch
---

A tenant no longer gets stuck in `provisioning` if the database goes down while it's being set up, such as when a replica takes over from a MySQL server that crashed. It becomes `failed` as soon as the database is back, so you can try again straight away. Before, that took 15 minutes. A tenant that was already done becomes `ready`, and not `failed`.
