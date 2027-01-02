import { X509Certificate } from 'node:crypto';
import { createSecureContext } from 'node:tls';

import { checkField, RequestError } from './errors';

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

/** In `connection`, null goes back to the shared setting */
export type TenantChanges = Partial<Hostnames> & Pick<NewTenant, 'config' | 'connection'>;

/** Stands for the control database in STRAPI_TENANT, so no tenant can have it as an id */
export const CONTROL_ID = 'control';

// Also names the tenant's database and folder, so leave out everything that means something in either
export const TENANT_ID_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
export const MAX_ID_LENGTH = 24;
const HOSTNAME_RE = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/;
const MAX_HOSTNAME_LENGTH = 253;
const EMAIL_RE = /^[^\s@]+@[^\s@]+$/;

const CHANGEABLE_FIELDS = ['hostname', 'associatedHostnames', 'config', 'connection'];
const TENANT_FIELDS = ['id', ...CHANGEABLE_FIELDS, 'storage', 'admin'];
const ADMIN_FIELDS = ['email', 'firstname', 'lastname', 'password'];
// Drivers have options that read local files or run code, so only allow what a database needs
const CONNECTION_TEXTS = ['host', 'database', 'schema', 'user', 'password', 'filename'];
const CONNECTION_FIELDS = [...CONNECTION_TEXTS, 'port', 'ssl'];
const SSL_TEXTS = ['ca', 'cert', 'key'];
const SSL_SWITCHES = ['rejectUnauthorized', 'verifyIdentity'];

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

  const { password } = value;
  const read = (key: string) =>
    checkField(`admin.${key}`, () => {
      const text = value[key];
      if (typeof text !== 'string' || text.trim() === '' || text.length > 255) {
        throw new RequestError(400, `"admin.${key}" is missing`);
      }
      if (key === 'email' && !EMAIL_RE.test(text.trim())) {
        throw new RequestError(400, '"admin.email" is not an email');
      }
      return text.trim();
    });
  return {
    email: read('email').toLowerCase(),
    firstname: read('firstname'),
    lastname: read('lastname'),
    ...(password !== undefined && {
      password: checkField('admin.password', () => validatePassword(password)),
    }),
  };
};

/** Returns it as an object, because MySQL's driver doesn't take `true` */
const validateSsl = (value: unknown): Record<string, unknown> | false => {
  if (value === false) return false;
  // Postgres's driver always looks at the name in the certificate, and MySQL's only if it is told to
  if (value === true) return { verifyIdentity: true };
  if (!isRecord(value)) {
    throw new RequestError(400, '"connection.ssl" must be true, false or an object');
  }
  refuseUnknownFields(value, [...SSL_TEXTS, ...SSL_SWITCHES], 'connection.ssl.');

  for (const [key, inner] of Object.entries(value)) {
    const type = SSL_SWITCHES.includes(key) ? 'boolean' : 'string';
    if (typeof inner !== type) {
      const expected = type === 'boolean' ? 'true or false' : 'text';
      throw new RequestError(400, `"connection.ssl.${key}" must be ${expected}`);
    }
  }
  const { ca, cert, key } = value as Record<string, string | undefined>;
  try {
    // The drivers only find out when they connect, and then say nothing about where the mistake is
    createSecureContext({ ca, cert, key });
    // The line above accepts a `ca` without any certificate in it
    for (const text of [ca, cert]) if (text !== undefined) new X509Certificate(text);
  } catch {
    throw new RequestError(400, '"connection.ssl" has a certificate or key that can\'t be read');
  }
  return value;
};

const validateConnection = (value: unknown): Record<string, unknown> => {
  if (!isRecord(value) || Object.keys(value).length === 0) {
    throw new RequestError(400, '"connection" must be an object with the database to use');
  }
  refuseUnknownFields(value, CONNECTION_FIELDS, 'connection.');

  const { port, ssl } = value;
  for (const key of CONNECTION_TEXTS) {
    if (value[key] !== undefined && (typeof value[key] !== 'string' || value[key] === '')) {
      throw new RequestError(400, `"connection.${key}" must be text`);
    }
  }
  if (port !== undefined && !/^\d{1,5}$/.test(String(port))) {
    throw new RequestError(400, '"connection.port" must be a number');
  }
  return { ...value, ...(ssl !== undefined && { ssl: validateSsl(ssl) }) };
};

/** The same, but null goes back to the shared setting */
const validateConnectionChanges = (value: unknown): Record<string, unknown> => {
  if (!isRecord(value)) return validateConnection(value);
  const isRemoved = ([, inner]: [string, unknown]) => inner === null;
  const removed = Object.fromEntries(Object.entries(value).filter(isRemoved));
  refuseUnknownFields(removed, CONNECTION_FIELDS, 'connection.');

  const rest = Object.fromEntries(Object.entries(value).filter((entry) => !isRemoved(entry)));
  if (Object.keys(removed).length > 0 && Object.keys(rest).length === 0) return removed;
  return { ...removed, ...validateConnection(rest) };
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

const validateId = (id: unknown): string => {
  if (typeof id !== 'string' || !TENANT_ID_RE.test(id) || id.length > MAX_ID_LENGTH) {
    throw new RequestError(
      400,
      `"id" must be up to ${MAX_ID_LENGTH} lowercase letters, numbers and single hyphens`
    );
  }
  if (id === CONTROL_ID) throw new RequestError(400, `"${CONTROL_ID}" can't be used as an id`);
  return id;
};

export const validateNewTenant = (value: unknown): NewTenant => {
  if (!isRecord(value)) throw new RequestError(400, 'The request needs a JSON object');
  refuseUnknownFields(value, TENANT_FIELDS);

  const { id, hostname, associatedHostnames, connection, storage, config, admin } = value;
  return {
    id: checkField('id', () => validateId(id)),
    hostname: checkField('hostname', () => validateHostname(hostname, '"hostname"')),
    associatedHostnames: checkField('associatedHostnames', () =>
      validateHostnames(associatedHostnames ?? [], '"associatedHostnames"')
    ),
    connection: connection === undefined ? undefined : validateConnection(connection),
    storage: storage === undefined ? undefined : validateStorage(storage),
    config: config === undefined ? undefined : checkField('config', () => validateConfig(config)),
    admin: admin === undefined ? undefined : validateAdmin(admin),
  };
};

/** Only what was sent. The rest stays the way it is */
export const validateTenantChanges = (value: unknown): TenantChanges => {
  if (!isRecord(value)) throw new RequestError(400, 'The request needs a JSON object');
  refuseUnknownFields(value, CHANGEABLE_FIELDS);

  const { hostname, associatedHostnames, config, connection } = value;
  if ([hostname, associatedHostnames, config, connection].every((sent) => sent === undefined)) {
    throw new RequestError(400, 'Send "hostname", "associatedHostnames", "config" or "connection"');
  }
  return {
    ...(hostname !== undefined && {
      hostname: checkField('hostname', () => validateHostname(hostname, '"hostname"')),
    }),
    ...(associatedHostnames !== undefined && {
      associatedHostnames: checkField('associatedHostnames', () =>
        validateHostnames(associatedHostnames, '"associatedHostnames"')
      ),
    }),
    ...(config !== undefined && { config: checkField('config', () => validateConfig(config)) }),
    ...(connection !== undefined && { connection: validateConnectionChanges(connection) }),
  };
};

const SERVER_FIELDS = ['host', 'port', 'socketPath'];
const LOCATION_FIELDS = [...SERVER_FIELDS, 'database', 'schema', 'filename'];

const describe = (connection: Record<string, unknown>, fields: string[]): string =>
  JSON.stringify(
    fields.map((key) =>
      connection[key] === undefined ? null : String(connection[key]).toLowerCase()
    )
  );

/** Describes which database a connection opens, whichever user it signs in as */
export const describeDatabase = (connection: Record<string, unknown>): string =>
  describe(connection, LOCATION_FIELDS);

/** Whether two connections go to the same address, so that a password for one is meant for the other */
export const isSameServer = (a: Record<string, unknown>, b: Record<string, unknown>): boolean =>
  describe(a, SERVER_FIELDS) === describe(b, SERVER_FIELDS);
