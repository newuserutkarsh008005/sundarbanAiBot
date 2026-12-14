import { Router } from 'express';
import { clearSessionCookie, setSessionCookie } from './cookies.js';
import { loginBodySchema, passwordBodySchema } from './auth.schema.js';
import { publicSession, publicStudent } from './auth.service.js';
import { noStore, requireCsrf, requireSameOrigin, requireStudent } from './auth.middleware.js';

const maxAge = (session) => Math.max(0, (session.absoluteExpiresAt.getTime() - Date.now()) / 1000);

/**
 * /api/v1/auth: sign-in, sign-out, password change and "who am I". There is deliberately
 * no registration route: accounts are created only by the provisioning CLI.
 */
export function createAuthRouter({ authService, allowedOrigins }) {
  const router = Router();
  router.use(noStore, requireSameOrigin(allowedOrigins));

  router.post('/login', async (req, res) => {
    const body = loginBodySchema.parse(req.body ?? {});
    const result = await authService.login({
      email: body.email,
      password: body.password,
      ip: req.ip,
      userAgent: req.get('user-agent'),
      requestId: req.id,
      replaceToken: req.sessionToken,
    });
    setSessionCookie(res, result.token, maxAge(result.session));
    res.json({ student: publicStudent(result.student), session: publicSession(result.session), csrfToken: result.csrfToken });
  });

  router.get('/me', requireStudent, (req, res) => {
    res.json({
      student: publicStudent(req.auth.student),
      session: publicSession(req.auth.session),
      csrfToken: req.auth.csrfToken,
    });
  });

  router.post('/logout', requireStudent, requireCsrf(authService), async (req, res) => {
    await authService.logout(req.auth, req.id);
    clearSessionCookie(res);
    res.status(204).end();
  });

  router.post('/password', requireStudent, requireCsrf(authService), async (req, res) => {
    const body = passwordBodySchema.parse(req.body ?? {});
    const result = await authService.changePassword(req.auth, {
      currentPassword: body.currentPassword,
      newPassword: body.newPassword,
      userAgent: req.get('user-agent'),
      requestId: req.id,
    });
    setSessionCookie(res, result.token, maxAge(result.session));
    res.json({ student: publicStudent(result.student), session: publicSession(result.session), csrfToken: result.csrfToken });
  });

  return router;
}
