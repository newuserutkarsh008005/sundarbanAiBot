import { config } from '../config/env.js';

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };
const threshold = LEVELS[config.logLevel];

// Structured JSON lines in production (easy to ship to a log service);
// a compact human-readable format everywhere else.
const pretty = !config.isProduction;

// Never log credentials, hashes, session/CSRF tokens, cookies or connection strings.
const SENSITIVE_KEY = /pass(word)?|hash|token|cookie|authori[sz]ation|csrf|secret|database_?url|connection/i;
const SENSITIVE_TEXT = [/postgres(?:ql)?:\/\/[^\s'"]+/gi, /[a-z0-9.-]+\.neon\.tech[^\s'"]*/gi, /\$argon2id\$[^\s'"]+/g];

export function redactText(text) {
  let out = String(text);
  for (const re of SENSITIVE_TEXT) out = out.replace(re, '[redacted]');
  return out;
}

export function redact(value, depth = 0) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return redactText(value);
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactText(value.message),
      code: value.code,
      stack: value.stack ? redactText(value.stack) : undefined,
    };
  }
  if (typeof value !== 'object') return value;
  if (depth > 6) return '[truncated]';
  if (Array.isArray(value)) return value.map((v) => redact(v, depth + 1));
  const out = {};
  for (const [key, v] of Object.entries(value)) out[key] = SENSITIVE_KEY.test(key) ? '[redacted]' : redact(v, depth + 1);
  return out;
}

function serialize(meta) {
  if (!meta) return undefined;
  return redact(meta);
}

function write(level, message, meta) {
  if (LEVELS[level] < threshold) return;

  const data = serialize(meta);
  const stream = LEVELS[level] >= LEVELS.warn ? process.stderr : process.stdout;
  const time = new Date().toISOString();

  if (pretty) {
    const suffix = data && Object.keys(data).length ? ` ${JSON.stringify(data)}` : '';
    stream.write(`${time} ${level.toUpperCase().padEnd(5)} ${redactText(message)}${suffix}\n`);
  } else {
    stream.write(`${JSON.stringify({ time, level, message: redactText(message), ...data })}\n`);
  }
}

export const logger = {
  debug: (message, meta) => write('debug', message, meta),
  info: (message, meta) => write('info', message, meta),
  warn: (message, meta) => write('warn', message, meta),
  error: (message, meta) => write('error', message, meta),
};
