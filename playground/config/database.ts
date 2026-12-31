// The tests also use Postgres, for tenants who bring their own database
const client = process.env.DATABASE_CLIENT ?? 'mysql';

export default ({ env }) => ({
  connection: {
    client,
    connection: {
      // Like in Strapi's own template. It wins from the settings below
      ...(client === 'postgres' && { connectionString: env('DATABASE_URL') }),
      host: env('DATABASE_HOST', '127.0.0.1'),
      port: env.int('DATABASE_PORT', 3307),
      database: env('DATABASE_NAME'),
      user: env('DATABASE_USERNAME'),
      password: env('DATABASE_PASSWORD'),
      // Only safe because the playground's MySQL is on this machine. Over a network, set `ssl`.
      allowPublicKeyRetrieval: true,
    },
  },
});
