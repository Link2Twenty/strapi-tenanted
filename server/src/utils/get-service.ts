import type { Core } from '@strapi/strapi';
import type { Services } from '../services';

export const getService = <Name extends keyof Services>(
  strapi: Core.Strapi,
  name: Name
): Services[Name] => strapi.service(`plugin::strapi-tenanted.${name}`) as unknown as Services[Name];
