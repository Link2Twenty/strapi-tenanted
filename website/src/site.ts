export const repository = 'https://github.com/Link2Twenty/strapi-tenanted';

/** Returns the URL of a page on this site, which is served from a subfolder */
export const url = (path = '') => `${import.meta.env.BASE_URL.replace(/\/$/, '')}/${path}`;

// The docs pages in the order they appear in the menu. A page has to be listed here to be published.
export const docsMenu = [
  {
    title: 'Using the plugin',
    pages: [
      'getting-started',
      'limitations',
      'creating-tenants',
      'hostnames',
      'files',
      'databases',
      'tenant-settings',
      'moving-customers',
      'pausing-and-deleting',
      'root-user',
      'ai-assistants',
      'your-network',
      'your-code',
      'running-it',
      'settings',
    ],
  },
  {
    title: 'Developing the plugin',
    pages: [
      'development/local-setup',
      'development/how-it-works',
      'development/http-api',
      'development/making-changes',
    ],
  },
];
