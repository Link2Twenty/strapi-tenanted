type DatabaseError = { sqlMessage?: string; severity?: string; message?: string };

/**
 * What a database server said about an error, if it comes from there. Without the query, which says
 * nothing to someone who only wants to know what is wrong, and can have a password in it.
 */
export const getServerMessage = (error: unknown): string | undefined => {
  // MySQL's driver keeps the two apart. With Postgres, knex puts the query in front.
  const { sqlMessage, severity, message } = error as DatabaseError;
  return sqlMessage ?? (severity ? message?.split(' - ').at(-1) : undefined);
};
