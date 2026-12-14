import { z } from 'zod';
import { PASSWORD_MAX } from './password.js';

// Lengths are bounded before any hashing so a huge body cannot be fed to Argon2.
export const loginBodySchema = z
  .object({
    email: z.string().trim().min(3).max(254),
    password: z.string().min(1).max(PASSWORD_MAX * 4),
  })
  .strict();

export const passwordBodySchema = z
  .object({
    currentPassword: z.string().min(1).max(PASSWORD_MAX * 4),
    newPassword: z.string().min(1).max(PASSWORD_MAX * 4),
  })
  .strict();
