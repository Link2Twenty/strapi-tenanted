---
'strapi-tenanted': patch
---

When code in Strapi calls Strapi itself, the key that goes with the request only works for the tenant that the code works for. In rare cases another program on the same machine could see that key, and use it to name any tenant.
