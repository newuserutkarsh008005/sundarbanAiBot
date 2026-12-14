import { Router } from 'express';
import { config } from '../config/env.js';

/**
 * @param {{ checkDatabase: () => Promise<{ status: string }> }} deps
 */
export function createHealthRouter({ checkDatabase }) {
  const router = Router();

  /**
   * GET /api/v1/health — liveness.
   * Always 200 while the process is serving requests, so a slow or sleeping
   * database never causes a restart loop. `status` is "degraded" when the
   * database is not reachable or not configured.
   */
  router.get('/', async (_req, res) => {
    const database = await checkDatabase();
    res.json({
      status: database.status === 'up' ? 'ok' : 'degraded',
      service: config.appName,
      version: config.version,
      environment: config.env,
      uptimeSeconds: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
      database,
    });
  });

  /**
   * GET /api/v1/health/ready — readiness.
   * 200 only when the database answers; 503 otherwise. Use this for load
   * balancer / deployment readiness probes.
   */
  router.get('/ready', async (_req, res) => {
    const database = await checkDatabase();
    const ready = database.status === 'up';
    res.status(ready ? 200 : 503).json({
      status: ready ? 'ready' : 'not_ready',
      timestamp: new Date().toISOString(),
      database,
    });
  });

  return router;
}
