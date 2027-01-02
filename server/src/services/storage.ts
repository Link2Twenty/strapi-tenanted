import fs from 'node:fs/promises';
import path from 'node:path';

import { decryptJson } from '../utils/encryption';
import { RequestError } from '../utils/errors';
import { getService } from '../utils/get-service';
import { loadProvider } from '../utils/load-provider';

import type { Core } from '@strapi/strapi';
import type { PluginConfig } from '../config';
import type { Tenant } from './registry';

export type ProviderOptions = Record<string, unknown>;

/** What the functions in the plugin's config get to know about a tenant: only what never changes */
export type StorageTenant = {
  id: string;
  /** The `storage` that was sent when the tenant was created */
  storage?: Record<string, unknown>;
};

type Provider = Record<string, unknown>;
type ProviderModule = { init(options: ProviderOptions): Provider };
type UploadConfig = {
  provider?: string;
  providerOptions?: ProviderOptions;
  actionOptions?: Record<string, unknown>;
};

// Called with the new file, the old file and then their options. Other methods take a file and options
const REPLACE_METHODS = ['replace', 'replaceStream'];

const isInside = (parent: string, child: string) => {
  const relative = path.relative(parent, child);
  return !relative.startsWith('..') && !path.isAbsolute(relative);
};

/**
 * Gives each tenant its own place for files. With Strapi's local provider that is a public folder of
 * their own. With any other provider, it is whatever the options for that tenant say, such as a bucket.
 */
const createStorage = ({ strapi }: { strapi: Core.Strapi }) => {
  const tenancy = getService(strapi, 'tenancy');
  const { uploads } = strapi.config.get<PluginConfig>('plugin::strapi-tenanted');
  const upload = strapi.config.get<UploadConfig>('plugin::upload') ?? {};

  const providerName = (upload.provider ?? 'local').toLowerCase();
  const isLocal = providerName === 'local';
  const sharedOptions = upload.providerOptions ?? {};
  const directory = path.resolve(strapi.dirs.app.root, uploads.directory);

  // By uid, because a new tenant can get the id of one that was removed
  const providers = new Map<string, Provider>();
  // The tenant whose provider is being created, which finds its folder through strapi.dirs
  let initializing: Tenant | undefined;

  if (!isLocal && !uploads.providerOptions) {
    throw new Error(
      `strapi-tenanted needs "uploads.providerOptions" in its config with the upload provider "${providerName}". Without it, all tenants would share one place for their files`
    );
  }
  if (isInside(strapi.dirs.static.public, directory)) {
    throw new Error(
      `"uploads.directory" can't be in ${strapi.dirs.static.public}, because every hostname serves that folder`
    );
  }

  const getPublicDir = (tenantId: string) => path.join(directory, tenantId, 'public');

  const describe = ({ id, storage }: Tenant): StorageTenant => ({
    id,
    storage: storage ? decryptJson(strapi, storage) : undefined,
  });

  const resolveOptions = (tenant: StorageTenant): ProviderOptions => {
    if (isLocal) return sharedOptions;

    const options = uploads.providerOptions!(tenant, sharedOptions);
    if (JSON.stringify(options) === JSON.stringify(sharedOptions)) {
      throw new Error(
        `"uploads.providerOptions" returned the shared options for the tenant "${tenant.id}", so its files would not be separate`
      );
    }
    return options;
  };

  /** Creates a provider like the upload plugin does, on top of the same defaults */
  const createProvider = (tenant: Tenant, defaults: object): Provider => {
    const options = resolveOptions(describe(tenant));
    let instance: Provider;
    initializing = tenant;
    try {
      instance = loadProvider<ProviderModule>(strapi, 'upload', providerName).init(options);
    } finally {
      initializing = undefined;
    }

    const { actionOptions = {} } = upload;
    const provider: Provider = Object.create(defaults);
    // Also looks at inherited methods, for providers that are classes
    for (let level = instance; level && level !== Object.prototype;) {
      for (const name of Object.getOwnPropertyNames(level)) {
        const isMethod = name !== 'constructor' && typeof instance[name] === 'function';
        if (!isMethod || Object.hasOwn(provider, name)) continue;

        const optionsIndex = REPLACE_METHODS.includes(name) ? 2 : 1;
        provider[name] = async (...args: unknown[]) => {
          while (args.length < optionsIndex) args.push(undefined);
          args[optionsIndex] ??= actionOptions[name];
          return (instance[name] as (...args: unknown[]) => unknown)(...args);
        };
      }
      level = Object.getPrototypeOf(level);
    }
    return provider;
  };

  return {
    isLocal,
    getPublicDir,

    /** The folder that strapi.dirs should give as the public one, if it isn't the shared one */
    getCurrentPublicDir(): string | undefined {
      // While Strapi starts, it reads this for the files that every hostname serves
      const tenant = initializing ?? (strapi.isLoaded ? tenancy.current() : undefined);
      return tenant && getPublicDir(tenant.id);
    },

    /** The current tenant's provider, or the shared one for the control database */
    getProvider(shared: Provider): Provider {
      tenancy.assertOpen();
      const tenant = tenancy.current();
      if (!tenant) return shared;

      let provider = providers.get(tenant.uid);
      if (!provider) {
        provider = createProvider(tenant, Object.getPrototypeOf(shared));
        providers.set(tenant.uid, provider);
      }
      return provider;
    },

    /** Throws if a new tenant's files would end up in the same place as another's */
    assertSeparate(tenant: StorageTenant, others: Tenant[]): void {
      if (tenant.storage && !uploads.providerOptions) {
        throw new RequestError(
          400,
          '"storage" needs "uploads.providerOptions" in the plugin\'s config'
        );
      }
      if (isLocal) return;

      const options = JSON.stringify(resolveOptions(tenant));
      const isUsed = others.some(
        (other) => JSON.stringify(resolveOptions(describe(other))) === options
      );
      if (isUsed) throw new RequestError(409, 'Another tenant already uses that storage');
    },

    /** Prepares the place for a new tenant's files */
    async setUp(tenant: Tenant): Promise<void> {
      const folder = path.join(directory, tenant.id);
      let isCreated = false;
      try {
        if (isLocal) {
          await fs.mkdir(directory, { recursive: true });
          // Fails if it exists, so a new tenant never gets files that were left behind
          await fs.mkdir(folder);
          isCreated = true;
          await fs.mkdir(path.join(getPublicDir(tenant.id), 'uploads'), { recursive: true });
        }
        const details = describe(tenant);
        await uploads.setUp?.(details, resolveOptions(details));
      } catch (error) {
        // Created just now. Trying again, or another tenant with this id, would find it and fail
        if (isCreated) {
          await fs
            .rm(folder, { recursive: true, force: true })
            .catch((removeError) => strapi.log.error(removeError));
        }
        const { message } = error as Error;
        throw new Error(`Could not prepare the storage: ${message}`, { cause: error });
      }
    },

    /** Removes a tenant's files. This can't be undone */
    async tearDown(tenant: Tenant): Promise<void> {
      try {
        if (isLocal) {
          await fs.rm(path.join(directory, tenant.id), { recursive: true, force: true });
        } else if (!uploads.tearDown) {
          strapi.log.warn(
            `[strapi-tenanted] The files of "${tenant.id}" are still in its storage, because "uploads.tearDown" is not set`
          );
        }
        const details = describe(tenant);
        await uploads.tearDown?.(details, resolveOptions(details));
        providers.delete(tenant.uid);
      } catch (error) {
        const { message } = error as Error;
        throw new Error(`Could not remove the files: ${message}`, { cause: error });
      }
    },
  };
};

export type Storage = ReturnType<typeof createStorage>;

export default createStorage;
