import { config } from '../../config/env.js';

/**
 * Session cookie. `__Host-` prefix requires Secure + Path=/ + no Domain, so the
 * cookie cannot be set or read by a sibling subdomain. Browsers refuse Secure
 * cookies over plain http (except localhost in some browsers), so local http
 * development uses an un-prefixed, non-Secure cookie; that mode is refused in
 * production by env validation.
 */
export function sessionCookieName() {
  return config.auth.cookieInsecureDev ? 'aib_session' : '__Host-aib_session';
}

function attributes(maxAgeSeconds) {
  const parts = ['Path=/', 'HttpOnly', 'SameSite=Strict'];
  if (!config.auth.cookieInsecureDev) parts.push('Secure');
  if (maxAgeSeconds !== undefined) parts.push(`Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`);
  return parts.join('; ');
}

export function setSessionCookie(res, token, maxAgeSeconds) {
  res.append('Set-Cookie', `${sessionCookieName()}=${token}; ${attributes(maxAgeSeconds)}`);
}

export function clearSessionCookie(res) {
  res.append('Set-Cookie', `${sessionCookieName()}=; ${attributes(0)}`);
}

/** Minimal RFC 6265 cookie-header parser: name=value pairs separated by ';'. First occurrence wins. */
export function parseCookies(header) {
  const out = Object.create(null);
  if (typeof header !== 'string' || header.length > 8192) return out;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    let value = part.slice(eq + 1).trim();
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    if (!(name in out)) out[name] = value;
  }
  return out;
}

export function readSessionToken(req) {
  return parseCookies(req.headers.cookie)[sessionCookieName()];
}
