import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { NextRequest, NextResponse } from 'next/server';
import { apiHandler } from '@/lib/api-handler';
import { activateAiProviderProfile, isMaskedKeyPayload } from '@/lib/ai-config';
import { requireCurrentUserId } from '@/lib/context-storage';
import { decrypt, encrypt } from '@/lib/crypto';
import { requireGlobalAdminRole } from '@/lib/rbac';
import { safeFetch } from '@/lib/security/safe-fetch';

const path = '/api/config/ai/openrouter';
const cookie = 'openrouter_connection_flow';
const ttl = 600;
const options = { requireMembership: false };
const privateHeaders = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'Content-Type': 'text/plain; charset=utf-8' };

function allowedOrigin(request: NextRequest) {
  const url = request.nextUrl;
  if (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) return url.origin;
  const configured = process.env.NEXT_PUBLIC_APP_URL;
  if (!configured || url.protocol !== 'https:') return null;
  try { return new URL(configured).origin === url.origin ? url.origin : null; }
  catch { return null; }
}

export const POST = apiHandler(async (request: NextRequest) => {
  const userId = requireCurrentUserId();
  await requireGlobalAdminRole(userId);
  const origin = allowedOrigin(request);
  if (!origin || request.headers.get('origin') !== origin) {
    return new NextResponse('Origen no autorizado para conectar OpenRouter.', { status: 403, headers: privateHeaders });
  }

  const verifier = randomBytes(32).toString('base64url');
  const state = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const url = new URL('https://openrouter.ai/auth');
  url.search = new URLSearchParams({
    callback_url: new URL(path, origin).href, code_challenge: challenge, code_challenge_method: 'S256',
    state, key_label: 'Sistema1',
  }).toString();
  const response = NextResponse.redirect(url, { status: 303, headers: privateHeaders });
  response.cookies.set(cookie, await encrypt(JSON.stringify({ verifier, state, userId, origin, expiry: Date.now() + ttl * 1000 })), {
    httpOnly: true, sameSite: 'lax', secure: origin.startsWith('https:'), path, maxAge: ttl,
  });
  return response;
}, options);

export const GET = apiHandler(async (request: NextRequest) => {
  const userId = requireCurrentUserId();
  await requireGlobalAdminRole(userId);
  const origin = allowedOrigin(request);
  const finish = (message: string, status: number) => {
    const response = new NextResponse(message, { status, headers: privateHeaders });
    response.cookies.set(cookie, '', { httpOnly: true, sameSite: 'lax', secure: origin?.startsWith('https:') ?? false, path, maxAge: 0 });
    return response;
  };
  const code = request.nextUrl.searchParams.get('code');
  const state = request.nextUrl.searchParams.get('state');
  const sealed = request.cookies.get(cookie)?.value;
  if (!origin || !code || !state || !sealed || code.length > 2048 || !/^[A-Za-z0-9_-]{43}$/.test(state)) {
    return finish('No se conectó OpenRouter. Volvé a Sistema1 y reintentá.', 400);
  }
  try {
    const flow = JSON.parse(await decrypt(sealed));
    if (flow.userId !== userId || flow.origin !== origin || !Number.isFinite(flow.expiry) || flow.expiry < Date.now()
      || typeof flow.state !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(flow.state)
      || typeof flow.verifier !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(flow.verifier)
      || !timingSafeEqual(Buffer.from(state), Buffer.from(flow.state))) {
      return finish('La autorización no corresponde a esta sesión o venció. Reintentá desde Sistema1.', 400);
    }
    const response = await safeFetch('https://openrouter.ai/api/v1/auth/keys', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, timeoutMs: 10000, maxRedirects: 0,
      body: JSON.stringify({ code, code_verifier: flow.verifier, code_challenge_method: 'S256' }),
    });
    if (!response.ok) return finish('OpenRouter no pudo completar la autorización. La conexión anterior no cambió.', 502);
    const payload = await response.json();
    const key = payload?.key;
    if (typeof key !== 'string' || key.trim().length < 8 || isMaskedKeyPayload(key)) {
      return finish('OpenRouter no devolvió una clave utilizable. La conexión anterior no cambió.', 502);
    }
    const active = await activateAiProviderProfile('openrouter', 'openrouter/free', key);
    if (!active) return finish('No se guardó la conexión. Volvé a Sistema1 y reintentá.', 502);
    return finish('OpenRouter autorizado y activo con el modelo gratuito. Volvé a Sistema1 y tocá «Actualizar conexiones». La disponibilidad y el cupo los define OpenRouter.', 200);
  } catch {
    return finish('No se completó la conexión. Volvé a Sistema1 y reintentá.', 502);
  }
}, options);
