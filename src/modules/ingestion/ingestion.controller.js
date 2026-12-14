import { AppError } from '../../utils/AppError.js';

/** Thin HTTP layer: request → service → status code + JSON. */
export function createIngestionController(service) {
  return {
    async uploadPaper(req, res) {
      if (req.body === undefined || req.body === null || typeof req.body !== 'object') {
        throw new AppError(400, 'INVALID_JSON', 'Expected a JSON body with Content-Type: application/json');
      }
      const dryRun = req.query.dryRun === 'true';
      const result = await service.ingestPaper(req.body, { requestId: req.id, dryRun });
      res.status(result.status).json(result.body);
    },

    async getJob(req, res) {
      const includePayload = req.query.includePayload === 'true';
      res.json(await service.getJob(req.params.jobId, { includePayload }));
    },
  };
}
