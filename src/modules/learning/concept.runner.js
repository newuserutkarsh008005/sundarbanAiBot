import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { AppError } from '../../utils/AppError.js';
import { logger } from '../../utils/logger.js';

const unavailable = (message) => new AppError(503, 'PREDICTION_UNAVAILABLE', message);
const failed = () => new AppError(500, 'PREDICTION_FAILED', 'The concept prediction could not be computed');

/**
 * Runs the EXPERIMENTAL scripts/pyq/predict/concept_predictor.py `predict` (no shell) and parses its JSON.
 * Exit codes follow the champion runner: 3/4 data unavailable, 5 invalid argument or invalid mapping.
 */
export function createConceptPredictionRunner({ pythonBin, scriptPath, timeoutMs = 60_000, maxOutputBytes = 5 * 1024 * 1024 }) {
  return function runConceptPrediction({ targetTotal, minTier, seed }) {
    if (!existsSync(scriptPath)) return Promise.reject(unavailable('The concept predictor is not available on this server'));
    const args = ['-I', scriptPath, 'predict', '--min-tier', minTier, '--seed', String(seed), '--simulations', '20000'];
    if (targetTotal !== undefined) args.push('--target-total', String(targetTotal));

    return new Promise((resolve, reject) => {
      const child = spawn(pythonBin, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      const out = [];
      let outBytes = 0;
      let errText = '';
      let overflow = false;
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL');
      }, timeoutMs);
      child.stdout.on('data', (chunk) => {
        outBytes += chunk.length;
        if (outBytes > maxOutputBytes) {
          overflow = true;
          child.kill('SIGKILL');
        } else out.push(chunk);
      });
      child.stderr.on('data', (chunk) => {
        if (errText.length < 4096) errText += chunk.toString('utf8');
      });
      child.on('error', (err) => {
        clearTimeout(timer);
        if (err.code === 'ENOENT') reject(unavailable('The prediction runtime (Python) is not available on this server'));
        else {
          logger.error('Concept runner failed to start', { err });
          reject(failed());
        }
      });
      child.on('close', (code, signal) => {
        clearTimeout(timer);
        if (overflow || timedOut || signal) {
          logger.error('Concept runner stopped', { signal, overflow, timedOut });
          return reject(failed());
        }
        if (code === 3 || code === 4) return reject(unavailable('The concept prediction data is not available on this server'));
        if (code === 5) {
          logger.error('Concept runner rejected its input', { stderr: errText.slice(0, 500) });
          return reject(new AppError(400, 'VALIDATION_ERROR', 'Invalid concept prediction options or mapping data'));
        }
        if (code !== 0) {
          logger.error('Concept runner exited with an error', { code, stderr: errText.slice(0, 500) });
          return reject(failed());
        }
        try {
          resolve(JSON.parse(Buffer.concat(out).toString('utf8')));
        } catch {
          reject(failed());
        }
      });
    });
  };
}
