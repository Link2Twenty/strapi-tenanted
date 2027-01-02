import { root, run } from './playground.mts';

/**
 * Starts every server that the integration tests use, unless MYSQL_HOST points at another MySQL. The files
 * with tests start what they need as well, but they run at the same time. They would get in each other's way
 * when a container doesn't exist yet, because only one of them can create it.
 */
export const startServers = () => {
  const services = ['mysql-other', 'postgres', 's3'];
  if (!process.env.MYSQL_HOST) services.push('mysql');
  run('docker', ['compose', 'up', '--detach', '--wait', '--quiet-pull', ...services], {
    cwd: root,
  });
};
