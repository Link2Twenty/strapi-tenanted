// What `import type { ... } from 'strapi-tenanted/strapi-server'` gives to an app. It has what the docs explain, and not the
// rest of the plugin, so that the rest can change.
import type { PluginConfig } from '../config';
import type { Tenant as InternalTenant } from '../services/registry';
import type { Tenancy as InternalTenancy } from '../services/tenancy';

/** The `config` of `strapi-tenanted` in config/plugins.ts */
export type Config = Partial<Omit<PluginConfig, 'provisioning' | 'uploads'>> & {
  provisioning?: Partial<PluginConfig['provisioning']>;
  uploads?: Partial<PluginConfig['uploads']>;
};

export type Tenant = Pick<
  InternalTenant,
  'id' | 'uid' | 'hostname' | 'associatedHostnames' | 'state'
>;

/** The service `plugin::strapi-tenanted.tenancy` */
export type Tenancy = Pick<InternalTenancy, 'run' | 'bind'> & {
  /** The tenant that the running code belongs to, if there is one */
  current(): Tenant | undefined;
  /** Runs a callback as each tenant that is running, in turn. If it fails for one, the others still run */
  runForEach(callback: (tenant: Tenant) => unknown): Promise<void>;
};
