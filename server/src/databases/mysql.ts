import type { DatabaseServer } from './types';

type Variable = { Variable_name: string; Value: string };

// Together, these are different for every server, also for ones that were copied from each other
const SERVER_VARIABLES = ['server_uuid', 'hostname', 'port', 'lower_case_table_names'];

export const mysql: DatabaseServer = {
  async create(raw, name, password) {
    await raw('CREATE DATABASE ?? CHARACTER SET utf8mb4', [name]);
    try {
      await raw('CREATE USER ? IDENTIFIED BY ?', [name, password]);
      await raw('GRANT ALL PRIVILEGES ON ??.* TO ?', [name, name]);
    } catch (error) {
      // Created just now and still empty
      await raw('DROP DATABASE ??', [name]);
      throw error;
    }
    return { database: name, user: name, password };
  },

  async drop(raw, database, user) {
    await raw('DROP DATABASE IF EXISTS ??', [database]);
    await raw('DROP USER IF EXISTS ?', [user]);
  },

  async identify(connection) {
    const [variables]: Variable[][] = await connection.raw(
      'SHOW VARIABLES WHERE Variable_name IN (?, ?, ?, ?)',
      SERVER_VARIABLES
    );
    const [[{ name }]] = await connection.raw('SELECT DATABASE() AS name');
    const server = Object.fromEntries(variables.map((row) => [row.Variable_name, row.Value]));
    // Most servers don't care about case in the name of a database, except on Linux
    const isExact = server.lower_case_table_names === '0';
    return [server, isExact ? name : String(name).toLowerCase()];
  },
};
