---
strapi-tenanted: minor
---

The **Tenants** page shows when the server that was setting a tenant up has stopped, with a button to try again. Before, it said "Setting up" forever, and hid the problems of other tenants in the meantime. The API has this in `isInterrupted`. As before, it takes 15 minutes to notice.
