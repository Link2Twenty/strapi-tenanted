---
'strapi-tenanted': patch
---

Two changes to the same tenant at the same time are both kept. Before, changing only the settings could bring back the hostnames from just before someone else changed them, and two changes to the settings could undo each other. If two of them change the connection, the second one now gets a `409`.
