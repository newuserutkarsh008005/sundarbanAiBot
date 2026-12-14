import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { z } from 'zod';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

// Load .env from the project root if present. Variables already set in the
// real environment take precedence (loadEnvFile never overrides them).
const envFile = path.join(projectRoot, '.env');
if (existsSync(envFile)) {
  process.loadEnvFile(envFile);
}

// Treat an empty value (e.g. `DATABASE_URL=` copied from .env.example) as unset.
const emptyToUndefined = (value) => (value === '' ? undefined : value);

const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().min(0).max(65535).default(4000),
    LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error', 'silent']).default('info'),
    // Question-paper uploads can be large; keep the cap explicit and configurable.
    JSON_BODY_LIMIT: z.string().default('5mb'),
    // Runtime connection (Neon pooled URL). Optional outside production so the
    // server and tests run without a database; health then reports "not_configured".
    // DIRECT_URL is read only by the Prisma CLI, so it is not validated here.
    DATABASE_URL: z.preprocess(
      emptyToUndefined,
      z
        .string()
        .regex(/^postgres(ql)?:\/\//, 'must be a postgresql:// connection string')
        .optional(),
    ),
    // Shared secret for the x-ingestion-key header. Optional: when unset,
    // ingestion endpoints refuse every request (fail closed). Never logged.
    INGESTION_API_KEY: z.preprocess(emptyToUndefined, z.string().min(16, 'must be at least 16 characters').optional()),
    // Python interpreter for the prediction module (numpy, scipy, scikit-learn). Invoked without a shell.
    PYTHON_BIN: z.preprocess(emptyToUndefined, z.string().default('python3')),
    // Frozen, read-only MAD1 Quiz 1 baseline (relative paths resolve from the project root).
    PREDICTION_BASELINE_DIR: z.preprocess(emptyToUndefined, z.string().default('academic-data/MAD1/QUIZ_1/baseline/v1')),
    // --- Student authentication ---
    // HMAC key for login-attempt keys (email/IP are never stored in clear). Never logged.
    AUTH_HMAC_SECRET: z.preprocess(emptyToUndefined, z.string().min(32, 'must be at least 32 characters').optional()),
    SESSION_IDLE_MINUTES: z.coerce.number().int().min(5).max(24 * 60).default(120),
    SESSION_ABSOLUTE_HOURS: z.coerce.number().int().min(1).max(72).default(12),
    // Comma-separated origins allowed to send state-changing requests.
    AUTH_ALLOWED_ORIGINS: z.preprocess(emptyToUndefined, z.string().optional()),
    // Express "trust proxy" (hops). 0 = do not trust X-Forwarded-For.
    TRUST_PROXY: z.coerce.number().int().min(0).max(5).default(0),
    ARGON2_MEMORY_KIB: z.coerce.number().int().min(8192).max(1048576).default(65536),
    ARGON2_TIME_COST: z.coerce.number().int().min(1).max(10).default(3),
    // Local http only: drop the Secure flag / __Host- prefix. Refused in production.
    SESSION_COOKIE_INSECURE_DEV: z.preprocess(emptyToUndefined, z.enum(['true', 'false']).default('false')),
    // Legacy anonymous /learners/:id routes (in-memory). Refused in production.
    LEARNING_ANONYMOUS_DEV: z.preprocess(emptyToUndefined, z.enum(['true', 'false']).default('false')),
  })
  .superRefine((env, ctx) => {
    if (env.NODE_ENV === 'production' && !env.DATABASE_URL) {
      ctx.addIssue({
        code: 'custom',
        path: ['DATABASE_URL'],
        message: 'is required in production',
      });
    }
    if (env.NODE_ENV === 'production') {
      for (const key of ['SESSION_COOKIE_INSECURE_DEV', 'LEARNING_ANONYMOUS_DEV']) {
        if (env[key] === 'true') ctx.addIssue({ code: 'custom', path: [key], message: 'must not be enabled in production' });
      }
      if (!env.AUTH_HMAC_SECRET) ctx.addIssue({ code: 'custom', path: ['AUTH_HMAC_SECRET'], message: 'is required in production' });
      if (!env.AUTH_ALLOWED_ORIGINS) ctx.addIssue({ code: 'custom', path: ['AUTH_ALLOWED_ORIGINS'], message: 'is required in production' });
    }
  });

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  const problems = parsed.error.issues
    .map((issue) => `  - ${issue.path.join('.') || '(root)'}: ${issue.message}`)
    .join('\n');
  throw new Error(`Invalid environment configuration:\n${problems}`);
}

const pkg = JSON.parse(readFileSync(path.join(projectRoot, 'package.json'), 'utf8'));
const env = parsed.data;

export const config = Object.freeze({
  appName: pkg.name,
  version: pkg.version,
  env: env.NODE_ENV,
  isProduction: env.NODE_ENV === 'production',
  isTest: env.NODE_ENV === 'test',
  port: env.PORT,
  logLevel: env.LOG_LEVEL,
  jsonBodyLimit: env.JSON_BODY_LIMIT,
  databaseUrl: env.DATABASE_URL, // never log this value
  ingestionApiKey: env.INGESTION_API_KEY, // never log this value
  projectRoot,
  pythonBin: env.PYTHON_BIN,
  predictionBaselineDir: path.resolve(projectRoot, env.PREDICTION_BASELINE_DIR),
  auth: Object.freeze({
    hmacSecret: env.AUTH_HMAC_SECRET, // never log this value
    idleMinutes: env.SESSION_IDLE_MINUTES,
    absoluteHours: env.SESSION_ABSOLUTE_HOURS,
    allowedOrigins: Object.freeze(
      (env.AUTH_ALLOWED_ORIGINS ?? `http://localhost:${env.PORT},http://127.0.0.1:${env.PORT}`)
        .split(',')
        .map((o) => o.trim().replace(/\/$/, ''))
        .filter(Boolean),
    ),
    trustProxy: env.TRUST_PROXY,
    argon2: Object.freeze({ memoryCost: env.ARGON2_MEMORY_KIB, timeCost: env.ARGON2_TIME_COST, parallelism: 1 }),
    cookieInsecureDev: env.SESSION_COOKIE_INSECURE_DEV === 'true',
  }),
  learningAnonymousDev: env.LEARNING_ANONYMOUS_DEV === 'true',
});
