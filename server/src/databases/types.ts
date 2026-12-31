import type { Core } from '@strapi/strapi';

export type Connection = Core.Strapi['db']['connection'];
export type Raw = (sql: string, bindings?: string[]) => Promise<unknown>;

/** What is different for each kind of database server */
export type DatabaseServer = {
  /**
   * Creates a database, and a user with the same name that can only open that one. Fails if either
   * exists, so a new tenant never gets something that was left behind. If it fails, it leaves nothing,
   * so it can be tried again. Returns how to connect.
   *
   * @param password - only has letters, numbers, hyphens and underscores
   */
  create(raw: Raw, name: string, password: string): Promise<Record<string, unknown>>;
  /** Removes a database that `create` made, and the user that it made with it */
  drop(raw: Raw, name: string): Promise<void>;
  /** Describes the server and the database that a connection opened, the same for every connection */
  identify(connection: Connection, schema: unknown): Promise<unknown[]>;
};
