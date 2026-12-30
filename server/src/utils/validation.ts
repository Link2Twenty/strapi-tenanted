import { RequestError } from './errors';

export type NewAdmin = {
  email: string;
  firstname: string;
  lastname: string;
  /** Without one, the admin gets a link to choose a password */
  password?: string;
};

export type Hostnames = {
  /** Where the tenant's Strapi is. Links use this one */
  hostname: string;
  /** Others that belong to the tenant, such as the one of their website. Only for looking it up */
  associatedHostnames: string[];
};

/** Settings by section, like the files in the config folder */
export type ConfigOverrides = Record<string, unknown>;

export type NewTenant = Hostnames & {
  id: string;
  /** An existing database, for a customer who already has one */
  connection?: Record<string, unknown>;
  /** Passed on to `uploads.providerOptions` in the plugin's config, such as the name of a bucket */
  storage?: Record<string, unknown>;
  /** Settings that this tenant has instead of the shared ones */
  config?: ConfigOverrides;
  /** The customer's first admin user */
  admin?: NewAdmin;
};

export type TenantChanges = Partial<Hostnames> & Pick<NewTenant, 'config'>;

/** Stands for the control database in STRAPI_TENANT, so no tenant can have it as an id */
export const CONTROL_ID = 'control';

// Also names the tenant's database and folder, so leave out everything that means something in either
export const TENANT_ID_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
export const MAX_ID_LENGTH = 24;
const HOSTNAME_RE = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/;
const MAX_HOSTNAME_LENGTH = 253;
const EMAIL_RE = /^[^\s@]+@[^\s@]+$/;

const CHANGEABLE_FIELDS = ['hostname', 'associatedHostnames', 'config'];
const TENANT_FIELDS = ['id', ...CHANGEABLE_FIELDS, 'connection', 'storage', 'admin'];
const ADMIN_FIELDS = ['email', 'firstname', 'lastname', 'password'];
// Drivers have options that read local files or run code, so only allow what a database needs
const CONNECTION_FIELDS = ['host', 'port', 'database', 'schema', 'user', 'password', 'filename'];

const UNSAFE_KEYS = ['__proto__', 'constructor', 'prototype'];

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const normalizeHostname = (hostname: string): string =>
  hostname.toLowerCase().replace(/\.$/, '');

/** Returns a hostname the way it is compared with a request's */
const validateHostname = (value: unknown, name: string): string => {
  const hostname = typeof value === 'string' ? normalizeHostname(value) : '';
  if (!HOSTNAME_RE.test(hostname) || hostname.length > MAX_HOSTNAME_LENGTH) {
    throw new RequestError(
      400,
      value === undefined
        ? `${name} is missing`
        : `${JSON.stringify(value)} in ${name} is not a hostname. Leave out the protocol and port`
    );
  }
  return hostname;
};

export const validateHostnames = (value: unknown, name: string): string[] => {
  if (!Array.isArray(value)) throw new RequestError(400, `${name} must be a list of hostnames`);
  return [...new Set(value.map((entry) => validateHostname(entry, name)))];
};

// A misspelled field would otherwise be ignored, and the tenant would be set up without it
const refuseUnknownFields = (value: Record<string, unknown>, allowed: string[], prefix = '') => {
  const unknown = Object.keys(value).find((key) => !allowed.includes(key));
  if (unknown) throw new RequestError(400, `Unknown field "${prefix}${unknown}"`);
};

/** The same rules as Strapi has for admin users */
const validatePassword = (password: unknown): string => {
  if (typeof password !== 'string') throw new RequestError(400, '"admin.password" must be text');

  const problem = [
    [password.length < 8, 'must have at least 8 characters'],
    [Buffer.byteLength(password) > 72, 'must be less than 73 bytes'],
    [!/[a-z]/.test(password), 'must contain at least one lowercase character'],
    [!/[A-Z]/.test(password), 'must contain at least one uppercase character'],
    [!/\d/.test(password), 'must contain at least one number'],
  ].find(([isWrong]) => isWrong);
  if (problem) throw new RequestError(400, `"admin.password" ${problem[1]}`);
  return password;
};

const validateAdmin = (value: unknown): NewAdmin => {
  if (!isRecord(value)) throw new RequestError(400, '"admin" must be an object');
  refuseUnknownFields(value, ADMIN_FIELDS, 'admin.');

  const read = (key: string) => {
    const text = value[key];
    if (typeof text !== 'string' || text.trim() === '' || text.length > 255) {
      throw new RequestError(400, `"admin.${key}" is missing`);
    }
    return text.trim();
  };
  const admin = { email: read('email'), firstname: read('firstname'), lastname: read('lastname') };
  if (!EMAIL_RE.test(admin.email)) throw new RequestError(400, '"admin.email" is not an email');
  return {
    ...admin,
    email: admin.email.toLowerCase(),
    ...(value.password !== undefined && { password: validatePassword(value.password) }),
  };
};

const validateConnection = (value: unknown): Record<string, unknown> => {
  if (!isRecord(value) || Object.keys(value).length === 0) {
    throw new RequestError(400, '"connection" must be an object with the database to use');
  }
  refuseUnknownFields(value, CONNECTION_FIELDS, 'connection.');
  return value;
};

const validateStorage = (value: unknown): Record<string, unknown> => {
  if (!isRecord(value)) throw new RequestError(400, '"storage" must be an object');
  return value;
};

/** Refuses settings that could never be read, or that would change more than this tenant */
const validateConfig = (value: unknown, path = 'config'): ConfigOverrides => {
  if (!isRecord(value)) throw new RequestError(400, `"${path}" must be an object`);
  for (const [key, inner] of Object.entries(value)) {
    if (UNSAFE_KEYS.includes(key) || key.includes('.')) {
      throw new RequestError(400, `Unknown field ${JSON.stringify(key)} in "${path}"`);
    }
    if (isRecord(inner)) validateConfig(inner, `${path}.${key}`);
  }
  return value;
};

export const validateNewTenant = (value: unknown): NewTenant => {
  if (!isRecord(value)) throw new RequestError(400, 'The request needs a JSON object');
  refuseUnknownFields(value, TENANT_FIELDS);

  const { id, connection, storage, config, admin } = value;
  if (typeof id !== 'string' || !TENANT_ID_RE.test(id) || id.length > MAX_ID_LENGTH) {
    throw new RequestError(
      400,
      `"id" must be up to ${MAX_ID_LENGTH} lowercase letters, numbers and single hyphens`
    );
  }
  if (id === CONTROL_ID) throw new RequestError(400, `"${CONTROL_ID}" can't be used as an id`);

  return {
    id,
    hostname: validateHostname(value.hostname, '"hostname"'),
    associatedHostnames: validateHostnames(
      value.associatedHostnames ?? [],
      '"associatedHostnames"'
    ),
    connection: connection === undefined ? undefined : validateConnection(connection),
    storage: storage === undefined ? undefined : validateStorage(storage),
    config: config === undefined ? undefined : validateConfig(config),
    admin: admin === undefined ? undefined : validateAdmin(admin),
  };
};

/** Only what was sent. The rest stays the way it is */
export const validateTenantChanges = (value: unknown): TenantChanges => {
  if (!isRecord(value)) throw new RequestError(400, 'The request needs a JSON object');
  refuseUnknownFields(value, CHANGEABLE_FIELDS);

  const { hostname, associatedHostnames, config } = value;
  if (hostname === undefined && associatedHostnames === undefined && config === undefined) {
    throw new RequestError(400, 'Send "hostname", "associatedHostnames" or "config"');
  }
  return {
    ...(hostname !== undefined && { hostname: validateHostname(hostname, '"hostname"') }),
    ...(associatedHostnames !== undefined && {
      associatedHostnames: validateHostnames(associatedHostnames, '"associatedHostnames"'),
    }),
    ...(config !== undefined && { config: validateConfig(config) }),
  };
};

const LOCATION_FIELDS = ['host', 'port', 'socketPath', 'database', 'schema', 'filename'];

/** Describes which database a connection opens, whichever user it signs in as */
export const describeDatabase = (connection: Record<string, unknown>): string =>
  JSON.stringify(
    LOCATION_FIELDS.map((key) =>
      connection[key] === undefined ? null : String(connection[key]).toLowerCase()
    )
  );
