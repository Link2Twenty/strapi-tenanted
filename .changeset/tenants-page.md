---
'strapi-tenanted': patch
---

The **Tenants** page is easier to rely on:

- All buttons stay in view with long hostnames and on narrow screens. On a phone, what there is about a tenant is below each other.
- It looks for problems again after each change, so "Not working" goes away when it's over.
- It says when Strapi doesn't answer, and goes on when it's back.
- The question before you delete a tenant has the number of days from `keepDeletedForDays`. The API has it in `meta` of the list.
- Screen readers say which tenant a button is for.
