import path from 'node:path';
import express from 'express';
import { config } from './config/env.js';
import { requestId } from './middleware/requestId.js';
import { requestLogger } from './middleware/requestLogger.js';
import { notFound } from './middleware/notFound.js';
import { errorHandler } from './middleware/errorHandler.js';
import { requireIngestionKey } from './middleware/requireIngestionKey.js';
import { createApiRouter } from './routes/index.js';
import { checkDatabase as defaultCheckDatabase, getPrisma } from './config/database.js';
import { createIngestionService } from './modules/ingestion/ingestion.service.js';
import { createIngestionRepository } from './modules/ingestion/ingestion.repository.js';
import { defaultPredictionService } from './modules/prediction/index.js';
import { defaultLearningService, defaultStudentLearningService } from './modules/learning/index.js';
import { defaultAuthService } from './modules/auth/index.js';
import { securityHeaders } from './middleware/securityHeaders.js';

function defaultIngestionService() {
  const prisma = getPrisma();
  return createIngestionService({ repo: prisma ? createIngestionRepository(prisma) : null });
}

/**
 * Builds the Express app without binding a port, so tests can start it
 * on an ephemeral port and the server entry point stays thin.
 *
 * @param {{ checkDatabase?: Function, ingestionService?: object, ingestionApiKey?: string, predictionService?: object, learningService?: object }} [deps]
 *   Overridable for tests.
 */
export function createApp({
  checkDatabase = defaultCheckDatabase,
  ingestionService = defaultIngestionService(),
  ingestionApiKey = config.ingestionApiKey,
  predictionService = defaultPredictionService(),
  learningService = defaultLearningService(),
  authService = defaultAuthService(),
  studentLearningService = defaultStudentLearningService(),
  allowedOrigins = config.auth.allowedOrigins,
  legacyLearnerRoutes = config.isTest || (config.learningAnonymousDev && !config.isProduction),
  publicDir = path.join(config.projectRoot, 'public'),
} = {}) {
  const app = express();

  app.disable('x-powered-by');
  app.set('trust proxy', config.auth.trustProxy);
  app.use(securityHeaders);

  app.use(requestId);
  app.use(requestLogger);
  // Authenticate ingestion requests BEFORE parsing their (potentially large) bodies.
  app.use('/api/v1/ingestion', requireIngestionKey(ingestionApiKey));
  app.use(express.json({ limit: config.jsonBodyLimit }));

  app.use(
    '/api/v1',
    createApiRouter({
      checkDatabase,
      ingestionService,
      ingestionApiKey,
      predictionService,
      learningService,
      legacyLearnerRoutes,
      authService,
      allowedOrigins,
      studentLearningService,
    }),
  );

  // The student web app (static files; same origin as the API, so cookies stay first-party).
  if (publicDir) {
    app.use(express.static(publicDir, { index: 'index.html', dotfiles: 'ignore', maxAge: config.isProduction ? '1h' : 0 }));
  }

  app.use(notFound);
  app.use(errorHandler);

  return app;
}
