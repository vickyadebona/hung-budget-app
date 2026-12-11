import type { APIRoute } from 'astro';
import { COOKIE, SESSION_DAYS, allowedEmails, createSession, devSignInAllowed } from '../../lib/auth';

const LOCAL = new Set(['localhost', '127.0.0.1', '[::1]']);

// Local-only shortcut. Refuses to work unless AUTH_DEV=1 on a copy with local data, opened at a local address, never over https.
export const GET: APIRoute = async ({ cookies, url, redirect }) => {
  if (!devSignInAllowed() || url.protocol === 'https:' || !LOCAL.has(url.hostname)) return new Response('Not found', { status: 404 });
  const email = allowedEmails()[0] ?? 'dev@localhost';
  cookies.set(COOKIE, createSession(email, 'Dev user'), { httpOnly: true, sameSite: 'lax', path: '/', maxAge: SESSION_DAYS * 86400 });
  return redirect('/');
};
