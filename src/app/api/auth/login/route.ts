import { NextRequest, NextResponse } from 'next/server';
import { createSession } from '@/lib/sessions';
import { reportInstalledActivation } from '@/lib/identity/relay-transport';
import { apiHandler } from '@/lib/api-handler';
import { validateRequest } from '@/lib/validate-request';
import { loginSchema } from '@/lib/validations/auth';
import { AuthService } from '@/lib/services/auth.service';
import { authRateLimiter } from '@/lib/rate-limiter';
import { getClientIp } from '@/lib/security/client-ip';

// ─── POST /api/auth/login ─────────────────────────────────────────────
export const POST = apiHandler(
  async (request: NextRequest) => {
    const ip = getClientIp(request);
    const body = await request.clone().json();
    const email = typeof body?.email === 'string' ? body.email : undefined;

    const rateCheck = authRateLimiter.check(ip, email);
    if (!rateCheck.success) {
      return NextResponse.json(
        {
          error: 'Demasiados intentos de inicio de sesión. Intente nuevamente más tarde.',
          code: 'RATE_LIMIT_EXCEEDED',
        },
        { status: 429 },
      );
    }

    const validated = await validateRequest(request, loginSchema);
    if (validated instanceof NextResponse) return validated;

    try {
      const result = await AuthService.login(validated, { resumeVerification: true });

      // S4: a successful login clears ONLY the per-email failure bucket. The IP
      // bucket must survive, otherwise an attacker holding one valid account can
      // spray one password per account from the same IP and reset the IP counter
      // with a single good login (interleaved spray). `reset(null, ...)` leaves
      // the IP entry untouched; a mistyping user is still forgiven for their
      // own email.
      authRateLimiter.reset(null, email);

      const token = await createSession(result.user.id);
      // Only retry a pending local registration report; ordinary login never starts one.
      if (process.env.NODE_ENV !== 'test') await reportInstalledActivation(false);

      const response = NextResponse.json({
        user: result.user,
        companies: result.companies,
      });

      const isProd = process.env.NODE_ENV === 'production';
      response.cookies.set(isProd ? '__Host-session' : 'session', token, {
        httpOnly: true,
        secure: isProd,
        sameSite: 'lax',
        path: '/',
        maxAge: 7 * 24 * 60 * 60,
      });

      return response;
    } catch (err) {
      authRateLimiter.increment(ip, email);
      throw err;
    }
  },
  { allowAnonymous: true, requireMembership: false },
);
