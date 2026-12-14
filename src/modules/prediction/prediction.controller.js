import { predictionQuerySchema } from './prediction.schema.js';

/** Thin HTTP layer: validated query → service → JSON. */
export function createPredictionController(service) {
  return {
    async getMad1Quiz1(req, res) {
      const options = predictionQuerySchema.parse(req.query); // ZodError → 400 VALIDATION_ERROR
      res.json(await service.getMad1Quiz1Prediction(options));
    },
  };
}
