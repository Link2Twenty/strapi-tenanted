export default ({ env }) => ({
  connection: {
    // The tests also use Postgres, for tenants who bring their own database
    client: env('DATABASE_CLIENT', 'mysql'),
    connection: {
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
