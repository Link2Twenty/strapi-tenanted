import { overrideConfig } from '../utils/override-config';

import type { Core } from '@strapi/strapi';
import type { Tenancy } from '../services/tenancy';

const URL_SETTINGS = ['server.url', 'server.absoluteUrl', 'admin.url', 'admin.absoluteUrl'];
const HOSTNAME_RE = /^(https?:\/\/)([^/:]+)/i;

/**
 * Strapi has one address in its config, and uses it for links in emails and for redirects. This gives
 * each tenant their own hostname in it, with the same protocol, port and path.
 */
export const isolateAddresses = (strapi: Core.Strapi, tenancy: Tenancy) => {
  const publicUrl = strapi.config.get<string>('server.absoluteUrl');
  const publicHostname = HOSTNAME_RE.exec(publicUrl)?.[2].toLowerCase();

  overrideConfig(strapi, (name, value) => {
    const isSection = name === 'server' || name === 'admin';
    if (!isSection && !URL_SETTINGS.includes(name)) return value;

    const hostname = tenancy.current()?.hostname;
    if (!hostname) return value;

    const replace = (url: unknown) =>
      typeof url === 'string'
        ? url.replace(HOSTNAME_RE, (address, protocol, current) =>
            // An address somewhere else, such as an admin panel with its own server, stays as it is
            current.toLowerCase() === publicHostname ? `${protocol}${hostname}` : address
          )
        : url;

    if (!isSection) return replace(value);
    const section = value as { url?: unknown; absoluteUrl?: unknown };
    return { ...section, url: replace(section.url), absoluteUrl: replace(section.absoluteUrl) };
  });
};
