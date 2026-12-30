import { getService } from './get-service';

import type { Core } from '@strapi/strapi';

type EncryptionService = {
  encrypt(value: string): string | null;
  decrypt(value: string): string | null;
};

/** Always uses the shared key, because a tenant can have one of their own for what is in their database */
const withEncryption = <T>(strapi: Core.Strapi, callback: (service: EncryptionService) => T): T =>
  getService(strapi, 'tenancy').runAsStrapi(() =>
    callback(strapi.service('admin::encryption') as unknown as EncryptionService)
  );

/** Encrypts something for the control database, such as a tenant's database password */
export const encryptJson = (strapi: Core.Strapi, value: unknown): string => {
  const encrypted = withEncryption(strapi, ({ encrypt }) => encrypt(JSON.stringify(value)));
  if (!encrypted) throw new Error('Set admin.secrets.encryptionKey in config/admin');
  return encrypted;
};

export const decryptJson = <T>(strapi: Core.Strapi, value: string): T => {
  const decrypted = withEncryption(strapi, ({ decrypt }) => decrypt(value));
  if (!decrypted) {
    throw new Error('Could not decrypt a value. Check admin.secrets.encryptionKey in config/admin');
  }
  return JSON.parse(decrypted);
};
