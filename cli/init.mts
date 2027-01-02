// Prepares a project for tenants: the database users, the settings in .env and the first root user.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';

export type InitOptions = {
  controlHostname?: string;
  databaseUser?: string;
  name?: string;
  yes?: boolean;
};
type Project = {
  appDir: string;
  requireFromApp: NodeJS.Require;
  /** Reads the config folder again, with what is in the environment by now */
  readConfig(): Promise<Config>;
  /** What was set before Strapi read .env, which wins from it */
  inherited: Set<string>;
};
type Config = { get<T>(name: string, fallback?: T): T };
type Settings = Record<string, unknown> & { connectionString?: string };
type Values = Record<string, string>;
/** Runs a statement. Names and values are filled in by the driver */
type Run = (sql: string, values?: string[]) => Promise<unknown>;
/** What to do, and how to undo it if something after it goes wrong */
type Step = { run: [string, string[]?]; undo?: [string, string[]?] };
type Names = {
  control: string;
  controlPassword: string;
  provisioner: string;
  provisionerPassword: string;
  prefix: string;
};
type Server = {
  label: string;
  /** Who can usually create other users */
  admin: string;
  connect(
    project: Project,
    settings: Settings,
    /** Without a database, it opens one that is always there */
    login: { user: string; password: string; database?: string }
  ): Promise<{ run: Run; end(): Promise<void> }>;
  listSteps(names: Names): Step[];
};

const DOCS = 'https://link2twenty.github.io/strapi-tenanted/docs';
// Short, because it also starts the names of tenants' databases
const NAME_RE = /^[a-z][a-z0-9]{0,6}$/;
const HOSTNAME_RE = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/;

/** The new user doesn't work with the settings of the project */
class SignInError extends Error {}

const createPassword = () => crypto.randomBytes(24).toString('base64url');

/** Another user and database on the same server */
const replaceInUrl = (address: string, user: string, password: string, database: string) => {
  const url = new URL(address);
  url.username = user;
  url.password = password;
  url.pathname = `/${database}`;
  return url.href;
};

// These are the same statements as in Getting started
const SERVERS: Record<string, Server | undefined> = {
  mysql: {
    label: 'MySQL',
    admin: 'root',
    async connect({ requireFromApp }, settings, login) {
      const client = await requireFromApp('mysql2/promise').createConnection({
        ...settings,
        // The one in config/database doesn't have to exist
        database: undefined,
        ...login,
      });
      return { run: (sql, values) => client.query(sql, values), end: () => client.end() };
    },
    listSteps: ({ control, controlPassword, provisioner, provisionerPassword, prefix }) => [
      {
        run: ['CREATE DATABASE ?? CHARACTER SET utf8mb4', [control]],
        undo: ['DROP DATABASE ??', [control]],
      },
      {
        run: ['CREATE USER ? IDENTIFIED BY ?', [control, controlPassword]],
        undo: ['DROP USER ?', [control]],
      },
      { run: ['GRANT ALL PRIVILEGES ON ??.* TO ?', [control, control]] },
      {
        run: ['CREATE USER ? IDENTIFIED BY ?', [provisioner, provisionerPassword]],
        undo: ['DROP USER ?', [provisioner]],
      },
      { run: ['GRANT CREATE USER ON *.* TO ?', [provisioner]] },
      {
        run: ['GRANT ALL PRIVILEGES ON ??.* TO ? WITH GRANT OPTION', [`${prefix}%`, provisioner]],
      },
    ],
  },
  postgres: {
    label: 'Postgres',
    admin: 'postgres',
    async connect({ requireFromApp }, { connectionString, ...settings }, login) {
      const { Client } = requireFromApp('pg');
      const { user, password, database = 'postgres' } = login;
      const client = new Client(
        connectionString
          ? { connectionString: replaceInUrl(connectionString, user, password, database) }
          : { ...settings, user, password, database }
      );
      await client.connect();
      return { run: (sql) => client.query(sql), end: () => client.end() };
    },
    // Postgres doesn't take names and passwords separately here. They only have characters that are safe
    listSteps: ({ control, controlPassword, provisioner, provisionerPassword }) => [
      {
        run: [`CREATE ROLE "${control}" LOGIN PASSWORD '${controlPassword}'`],
        undo: [`DROP ROLE "${control}"`],
      },
      { run: [`GRANT "${control}" TO CURRENT_USER`] },
      {
        run: [`CREATE DATABASE "${control}" OWNER "${control}"`],
        undo: [`DROP DATABASE "${control}"`],
      },
      { run: [`REVOKE CONNECT ON DATABASE "${control}" FROM PUBLIC`] },
      {
        run: [
          `CREATE ROLE "${provisioner}" LOGIN PASSWORD '${provisionerPassword}' CREATEDB CREATEROLE`,
        ],
        undo: [`DROP ROLE "${provisioner}"`],
      },
      { run: [`GRANT CONNECT ON DATABASE "${control}" TO "${provisioner}"`] },
    ],
  },
};

/** Does every step, or none. It isn't done until the check at the end is right as well */
const runSteps = async (run: Run, steps: Step[], check: () => Promise<void>) => {
  const undo: NonNullable<Step['undo']>[] = [];
  try {
    for (const step of steps) {
      await run(...step.run);
      if (step.undo) undo.unshift(step.undo);
    }
    await check();
  } catch (error) {
    for (const statement of undo) await run(...statement);
    throw error;
  }
};

/** Says what to do about the one thing that new projects run into */
const explain = ({ code, message }: Error & { code?: string }): string =>
  `${code ?? ''} ${message}`.includes('PUBLIC_KEY_RETRIEVAL')
    ? 'MySQL wants a secure connection for passwords. In config/database, set "ssl", or add "allowPublicKeyRetrieval: true" next to the password if MySQL is on this machine'
    : message;

/** Changes settings in the text of a .env file. What was there stays, as a comment */
export const changeEnv = (text: string, values: Values): string => {
  let changed = text;
  const added: string[] = [];
  for (const [name, value] of Object.entries(values)) {
    const line = new RegExp(`^[ \\t]*(?:export\\s+)?${name}\\s*=.*$`, 'gm');
    // The same name can be there more than once, and then the last one counts
    let left = changed.match(line)?.length ?? 0;
    if (left === 0) added.push(`${name}=${value}`);
    changed = changed.replace(line, (old) => {
      left -= 1;
      const comment = `# Before strapi-tenanted: ${old}`;
      return left === 0 ? `${comment}\n${name}=${value}` : comment;
    });
  }
  if (added.length === 0) return changed;
  const start = changed === '' || changed.endsWith('\n') ? changed : `${changed}\n`;
  return `${start}${start && '\n'}# For strapi-tenanted\n${added.join('\n')}\n`;
};

/** Asks questions in the terminal */
const createPrompt = () => {
  let isHidden = false;
  const output = new Writable({
    write(chunk, encoding, done) {
      if (!isHidden) process.stdout.write(chunk, encoding as BufferEncoding);
      done();
    },
  });
  const lines = createInterface({ input: process.stdin, output, terminal: true });
  return {
    async ask(question: string, fallback = ''): Promise<string> {
      const answer = await lines.question(fallback ? `${question} [${fallback}] ` : `${question} `);
      return answer.trim() || fallback;
    },
    async askSecret(question: string): Promise<string> {
      process.stdout.write(`${question} `);
      isHidden = true;
      try {
        return await lines.question('');
      } finally {
        isHidden = false;
        process.stdout.write('\n');
      }
    },
    close: () => lines.close(),
  };
};

const validateHostname = (value: string): string => {
  const hostname = value.toLowerCase();
  if (!HOSTNAME_RE.test(hostname)) {
    throw new Error(`"${value}" is not a hostname. Leave out the protocol and port`);
  }
  return hostname;
};

/** Finds what would go wrong later, before anything has changed */
const checkProject = (config: Config): { server: Server; settings: Settings } => {
  if (process.env.TENANTED_CONTROL_HOSTNAMES) {
    throw new Error('This project is already set up: it has TENANTED_CONTROL_HOSTNAMES');
  }

  const client = config.get<string>('database.connection.client');
  const server = SERVERS[client];
  if (!server) {
    throw new Error(
      `Tenants need MySQL or Postgres, and config/database uses "${client}". Choose one of those first: https://docs.strapi.io/cms/configurations/database`
    );
  }
  return { server, settings: config.get<Settings>('database.connection.connection') };
};

/** Makes sure that the project uses what is going to be in .env */
const checkValues = async (project: Project, values: Values) => {
  const fixed = Object.keys(values).find((name) => project.inherited.has(name));
  if (fixed) {
    throw new Error(
      `${fixed} is set outside of .env, which wins from what is in it. Unset it first, or follow the steps by hand: ${DOCS}/getting-started/#by-hand`
    );
  }

  Object.assign(process.env, values);
  const config = await project.readConfig();
  const settings = config.get<Settings>('database.connection.connection');
  const isUsed = values.DATABASE_URL
    ? settings.connectionString === values.DATABASE_URL
    : settings.database === values.DATABASE_NAME &&
      settings.user === values.DATABASE_USERNAME &&
      settings.password === values.DATABASE_PASSWORD;
  if (!isUsed) {
    throw new Error(
      'config/database has to read DATABASE_NAME, DATABASE_USERNAME and DATABASE_PASSWORD, like in a new Strapi project. Nothing was changed'
    );
  }
  if (!config.get('admin.secrets.encryptionKey')) {
    throw new Error(
      'config/admin has to read ENCRYPTION_KEY in "secrets.encryptionKey", like in a new Strapi project. Nothing was changed'
    );
  }
};

/** Strapi asks for the details itself. The first user of the control database is a root user */
const createRootUser = ({ appDir, requireFromApp }: Project): Promise<boolean> =>
  new Promise((resolve, reject) => {
    const bin = path.join(
      path.dirname(requireFromApp.resolve('@strapi/strapi/package.json')),
      'bin/strapi.js'
    );
    const child = spawn(process.execPath, [bin, 'admin:create-user'], {
      cwd: appDir,
      env: { ...process.env, STRAPI_TENANT: 'control' },
      stdio: 'inherit',
    });
    child.once('error', reject);
    child.once('close', (code) => resolve(code === 0));
  });

export const init = async (project: Project, options: InitOptions) => {
  const { name } = options;
  if (name !== undefined && !NAME_RE.test(name)) {
    throw new Error(
      '"--name" must be up to 7 lowercase letters and numbers, and start with a letter'
    );
  }
  const config = await project.readConfig();
  const { server, settings } = checkProject(config);
  const address = settings.connectionString
    ? new URL(settings.connectionString).host
    : [settings.host, settings.port].filter(Boolean).join(':');

  const isInteractive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const names: Names = {
    // An underscore can't be in the id of a tenant, so no tenant gets a database with one of these names
    control: name ? `${name}_control` : 'control',
    controlPassword: createPassword(),
    provisioner: name ? `${name}_provisioner` : 'provisioner',
    provisionerPassword: createPassword(),
    prefix: name ? `${name}-` : 'tenant-',
  };

  let { controlHostname, databaseUser } = options;
  let password = process.env.DATABASE_ADMIN_PASSWORD;
  if (isInteractive) {
    console.log(
      `This prepares ${server.label} at ${address} for tenants, and saves the settings in .env.\n`
    );
    const prompt = createPrompt();
    try {
      controlHostname ??= await prompt.ask(
        'Hostname where you will manage tenants?',
        'root.localhost'
      );
      databaseUser ??= await prompt.ask(
        `${server.label} user that can create databases and users?`,
        server.admin
      );
      password ??= await prompt.askSecret(`Password of ${databaseUser}? It isn't saved.`);
      console.log(`
This creates:
- the database "${names.control}", with a user of the same name
- the user "${names.provisioner}", which creates a database and a user for each new tenant
- a root user, who can sign in to every tenant
`);
      if (!options.yes && !/^y/i.test(await prompt.ask('Go on?', 'yes'))) {
        console.log('Nothing was changed');
        return;
      }
    } finally {
      prompt.close();
    }
  }
  if (!controlHostname || !databaseUser || password === undefined) {
    throw new Error(
      'Without a terminal to ask in, this needs --control-hostname, --database-user and DATABASE_ADMIN_PASSWORD'
    );
  }

  const values: Values = {
    ...(settings.connectionString
      ? {
          DATABASE_URL: replaceInUrl(
            settings.connectionString,
            names.control,
            names.controlPassword,
            names.control
          ),
        }
      : {
          DATABASE_NAME: names.control,
          DATABASE_USERNAME: names.control,
          DATABASE_PASSWORD: names.controlPassword,
        }),
    TENANTED_CONTROL_HOSTNAMES: validateHostname(controlHostname),
    TENANTED_PROVISIONER_USERNAME: names.provisioner,
    TENANTED_PROVISIONER_PASSWORD: names.provisionerPassword,
    ...(name && { TENANTED_DATABASE_PREFIX: names.prefix }),
    ...(!config.get('admin.secrets.encryptionKey') && {
      ENCRYPTION_KEY: crypto.randomBytes(32).toString('hex'),
    }),
  };
  await checkValues(project, values);

  const envFile = path.resolve(project.appDir, process.env.ENV_PATH ?? '.env');
  const env = fs.existsSync(envFile) ? fs.readFileSync(envFile, 'utf8') : '';
  // Finds out now if it can't be written, because the passwords would be lost otherwise
  fs.writeFileSync(envFile, env, { mode: 0o600 });

  const connection = await server
    .connect(project, settings, { user: databaseUser, password })
    .catch((error: Error) => {
      throw new Error(
        `Could not connect to ${server.label} as "${databaseUser}": ${explain(error)}`
      );
    });
  // With the same settings as Strapi will have
  const checkLogin = async () => {
    try {
      const own = await server.connect(project, settings, {
        user: names.control,
        password: names.controlPassword,
        database: names.control,
      });
      await own.end();
    } catch (error) {
      throw new SignInError(explain(error as Error));
    }
  };
  try {
    await runSteps(connection.run, server.listSteps(names), checkLogin).catch((error: Error) => {
      if (error instanceof SignInError) {
        throw new Error(
          `The new user "${names.control}" can't sign in, so nothing was changed: ${error.message}`
        );
      }
      // Not the whole error, because it can have the statement in it, and so a password
      throw new Error(
        `Could not prepare ${server.label}, so nothing was changed: ${error.message}. If another project uses these names on the same server, choose others with "--name"`
      );
    });
  } finally {
    await connection.end();
  }
  fs.writeFileSync(envFile, changeEnv(env, values));
  console.log(`Prepared ${server.label}, and saved the settings in ${path.basename(envFile)}`);

  const command = 'STRAPI_TENANT=control npx strapi admin:create-user';
  let hasUser = false;
  if (isInteractive) {
    console.log('\nNow create the root user:\n');
    hasUser = await createRootUser(project);
  }
  const url = `http://${values.TENANTED_CONTROL_HOSTNAMES}:${config.get('server.port', 1337)}/admin`;
  const steps = [
    ...(hasUser ? [] : [`Create the root user with "${command}"`]),
    'Start Strapi, such as with "npm run develop"',
    `Sign in at ${url}, and go to Tenants`,
  ];
  console.log(`
Next:
${steps.map((step, index) => `${index + 1}. ${step}`).join('\n')}
${
  /^DATABASE_(NAME|URL)=/m.test(env)
    ? `\nIf your old database has content, it is still there. To make it a tenant: ${DOCS}/moving-customers/\n`
    : ''
}
Keep a copy of .env somewhere safe. Without ENCRYPTION_KEY, nobody can open the tenants' databases.`);
};
