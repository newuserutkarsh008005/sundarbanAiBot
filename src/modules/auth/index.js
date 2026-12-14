import { config } from '../../config/env.js';
import { getPrisma } from '../../config/database.js';
import { createAuthService } from './auth.service.js';

export function defaultAuthService() {
  return createAuthService({ prisma: getPrisma(), auth: config.auth });
}

export { createAuthService } from './auth.service.js';
export { createAuthRouter } from './auth.routes.js';
export * from './auth.middleware.js';
