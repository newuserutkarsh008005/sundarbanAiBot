import { AppError } from '../../utils/AppError.js';
import { logger } from '../../utils/logger.js';
import { predictionOutputSchema } from './prediction.schema.js';

/**
 * MAD1 Quiz 1 predictions over the frozen baseline. The baseline is immutable, so results are cached
 * in memory per option set; concurrent identical requests share one Python run (single flight).
 * Failures are never cached.
 *
 * @param {{ runPrediction: Function, maxCacheEntries?: number }} deps
 */
export function createPredictionService({ runPrediction, maxCacheEntries = 64 }) {
  const cache = new Map();

  return {
    /** @param {{ term?: string, minConfidence: string, seed: number, targetTotal?: number }} options (already validated) */
    async getMad1Quiz1Prediction(options) {
      const key = JSON.stringify([options.term ?? null, options.minConfidence, options.seed, options.targetTotal ?? null]);
      if (!cache.has(key)) {
        const pending = Promise.resolve()
          .then(() => runPrediction(options))
          .then((raw) => {
            const parsed = predictionOutputSchema.safeParse(raw);
            if (!parsed.success) {
              logger.error('Prediction output failed validation', {
                issues: parsed.error.issues.slice(0, 5).map((i) => `${i.path.join('.')}: ${i.message}`),
              });
              throw new AppError(500, 'PREDICTION_FAILED', 'The prediction could not be computed');
            }
            return Object.freeze(parsed.data);
          });
        if (cache.size >= maxCacheEntries) cache.delete(cache.keys().next().value);
        cache.set(key, pending);
        pending.catch(() => cache.delete(key));
      }
      return cache.get(key);
    },
  };
}
