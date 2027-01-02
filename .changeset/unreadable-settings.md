---
'strapi-tenanted': patch
---

If the settings of one tenant can't be decrypted, such as after the encryption key changed, the **Tenants** page and the health check still work, and say which tenant it is and what to check. Before, both of them failed for every tenant.
