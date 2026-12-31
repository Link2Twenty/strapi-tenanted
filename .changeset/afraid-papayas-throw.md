---
strapi-tenanted: patch
---

Strapi doesn't start without `secrets.encryptionKey` in `config/admin`, and says how to set it. Before, creating a tenant without a key left a database behind, and trying again after adding the key failed.
