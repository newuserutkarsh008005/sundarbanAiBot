import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { AppError } from '../../utils/AppError.js';
import { logger } from '../../utils/logger.js';

const unavailable = (message) => new AppError(503, 'PREDICTION_UNAVAILABLE', message);
const failed = () => new AppError(500, 'PREDICTION_FAILED', 'The prediction could not be computed');

/**
 * Runs scripts/pyq/predict/predictor.py as a child process (no shell) and parses its JSON stdout.
 * Exit codes from the script: 3 baseline missing, 4 baseline integrity, 5 invalid argument.
 *
 * @param {{ pythonBin: string, scriptPath: string, baselineDir: string, timeoutMs?: number, maxOutputBytes?: number }} opts
 * @returns {(options: { term?: string, minConfidence: string, seed: number, targetTotal?: number }) => Promise<object>}
 */
export function createPythonPredictionRunner({
  pythonBin,
  scriptPath,
  baselineDir,
  timeoutMs = 60_000,
  maxOutputBytes = 5 * 1024 * 1024,
}) {
  return function runPrediction({ term, minConfidence, seed, targetTotal }) {
    if (!existsSync(path.join(baselineDir, 'baseline.json'))) {
      return Promise.reject(unavailable('The prediction baseline is not available on this server'));
    }
    const args = ['-I', scriptPath, '--baseline', baselineDir, '--min-confidence', minConfidence, '--seed', String(seed)];
    if (term) args.push('--term', term);
    if (targetTotal !== undefined) args.push('--target-total', String(targetTotal));

    return new Promise((resolve, reject) => {
      const child = spawn(pythonBin, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      const out = [];
      let outBytes = 0;
      let errText = '';
      let overflow = false;
      let timedOut = false;
      // Own timer rather than spawn's `timeout`, which is never cleared when the spawn itself fails (ENOENT).
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill('SIGKILL');
      }, timeoutMs);

      child.stdout.on('data', (chunk) => {
        outBytes += chunk.length;
        if (outBytes > maxOutputBytes) {
          overflow = true;
          child.kill('SIGKILL');
        } else {
          out.push(chunk);
        }
      });
      child.stderr.on('data', (chunk) => {
        if (errText.length < 4096) errText += chunk.toString('utf8');
      });

      child.on('error', (err) => {
        clearTimeout(timer);
        if (err.code === 'ENOENT') {
          reject(unavailable('The prediction runtime (Python) is not available on this server'));
        } else {
          logger.error('Prediction runner failed to start', { err });
          reject(failed());
        }
      });

      child.on('close', (code, signal) => {
        clearTimeout(timer);
        if (overflow || timedOut || signal) {
          logger.error('Prediction runner stopped', { signal, overflow, timedOut, timeoutMs });
          return reject(failed());
        }
        if (code === 3 || code === 4) {
          logger.error('Prediction baseline unusable', { code, stderr: errText.slice(0, 500) });
          return reject(unavailable('The prediction baseline is not available on this server'));
        }
        if (code === 5) {
          return reject(new AppError(400, 'VALIDATION_ERROR', 'Invalid prediction options'));
        }
        if (code !== 0) {
          logger.error('Prediction runner exited with an error', { code, stderr: errText.slice(0, 500) });
          return reject(failed());
        }
        try {
          resolve(JSON.parse(Buffer.concat(out).toString('utf8')));
        } catch {
          logger.error('Prediction runner returned invalid JSON');
          reject(failed());
        }
      });
    });
  };
}
