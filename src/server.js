import { createApp } from './app.js';
import { config } from './config/env.js';
import { disconnectDatabase } from './config/database.js';
import { logger } from './utils/logger.js';

const SHUTDOWN_TIMEOUT_MS = 10_000;

const app = createApp();

const server = app.listen(config.port, () => {
  logger.info(`Server listening on port ${server.address().port}`, {
    environment: config.env,
    version: config.version,
    database: config.databaseUrl ? 'configured' : 'not_configured',
  });
});

server.on('error', (err) => {
  logger.error('Server failed to start', { err });
  process.exit(1);
});

let shuttingDown = false;

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info(`${signal} received, shutting down gracefully`);

  // Stop accepting new connections; let in-flight requests finish,
  // then close the database pool.
  server.close(async (err) => {
    let exitCode = 0;
    if (err) {
      logger.error('Error closing HTTP server', { err });
      exitCode = 1;
    }
    try {
      await disconnectDatabase();
    } catch (dbErr) {
      logger.error('Error closing database connection', { err: dbErr });
      exitCode = 1;
    }
    logger.info('Shutdown complete');
    process.exit(exitCode);
  });

  setTimeout(() => {
    logger.error('Shutdown timed out, forcing exit');
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

process.on('unhandledRejection', (reason) => {
  logger.error('Unhandled promise rejection', { err: reason });
});

process.on('uncaughtException', (err) => {
  logger.error('Uncaught exception, exiting', { err });
  process.exit(1);
});
