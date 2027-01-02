---
'strapi-tenanted': patch
---

Tenants' webhooks, sign-in providers and files from a URL can't reach private addresses any more by writing them as an IPv6 address, such as `64:ff9b::10.0.0.5`. That only worked in networks that translate those to IPv4.
