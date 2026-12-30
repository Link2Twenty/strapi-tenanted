const DUPLICATE_CODES = ['ER_DUP_ENTRY', 'SQLITE_CONSTRAINT_UNIQUE', '23505'];

/** Whether the database refused something because it has to be unique */
export const isDuplicate = (error: unknown): boolean =>
  DUPLICATE_CODES.includes((error as { code: string }).code);
