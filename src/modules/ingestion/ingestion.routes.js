import { Router } from 'express';
import { requireIngestionKey } from '../../middleware/requireIngestionKey.js';
import { createIngestionController } from './ingestion.controller.js';

/**
 * /api/v1/ingestion — every route requires the x-ingestion-key header.
 *   POST /papers[?dryRun=true]            upload one complete paper
 *   GET  /jobs/:jobId[?includePayload=true] ingestion job status and report
 */
export function createIngestionRouter({ service, apiKey }) {
  const router = Router();
  const controller = createIngestionController(service);

  router.use(requireIngestionKey(apiKey));
  router.post('/papers', controller.uploadPaper);
  router.get('/jobs/:jobId', controller.getJob);

  return router;
}
