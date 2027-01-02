---
'strapi-tenanted': minor
---

Every new tenant gets an encryption key of their own, worked out from yours, for what Strapi and plugins encrypt in their database, such as API tokens that can be shown again. Nothing changes for the tenants that you already have, and for ones with their own `admin.secrets.encryptionKey`. The passwords of the databases still have your key, so keep that one safe.
