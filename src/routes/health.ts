// GET / and GET /health — port of src/routes/health.rs.
import type { RouteDef } from '../http';

export const routes: RouteDef[] = [
  {
    method: 'GET',
    pattern: '/',
    auth: 'public',
    handler: async ({ env }) => {
      const environment = typeof env.RUST_ENV === 'string' ? env.RUST_ENV : 'development';
      return Response.json({
        status: 'success',
        data: {
          service: 'jobify-backend',
          status: 'ok',
          health: '/health',
          public: ['/jobs', '/jobs/{id}', '/auth/register', '/auth/login'],
          authenticated: ['/auth/me', '/jobs/match', '/jobs/saved', '/alerts', '/notifications'],
          environment,
          timestamp: new Date().toISOString(),
        },
      });
    },
  },
  {
    method: 'GET',
    pattern: '/health',
    auth: 'public',
    handler: async ({ env }) => {
      const environment = typeof env.RUST_ENV === 'string' ? env.RUST_ENV : 'development';
      return Response.json({
        status: 'success',
        data: {
          status: 'ok',
          service: 'jobify-backend',
          timestamp: new Date().toISOString(),
          environment,
        },
      });
    },
  },
];
