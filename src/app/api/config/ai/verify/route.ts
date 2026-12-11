import { NextRequest, NextResponse } from 'next/server';
import { AI_CONFIG, AiProviderReconfigurationError, isCanonicalAiBaseUrl, resolveProviderBaseUrl, resolveProviderDefaultModel } from '@/lib/constants/ai-config';
import { apiHandler, type RouteContext } from '@/lib/api-handler';
import { requireCurrentUserId } from '@/lib/context-storage';
import { requireGlobalAdminRole } from '@/lib/rbac';
import { safeFetch } from '@/lib/security/safe-fetch';
import { getAiConfig, isMaskedKeyPayload } from '@/lib/ai-config';
import { prepareAiRequestBody } from '@/lib/ai-provider-request';

const failure = (status: number, code: string, error: string) =>
  NextResponse.json({ success: false, code, error }, { status });

export const POST = apiHandler(
  async (request: NextRequest, _context: RouteContext) => {
    const userId = requireCurrentUserId();
    await requireGlobalAdminRole(userId);
    try {
      const { apiKey, model, baseUrl, providerId, useSavedKey } = await request.json();
      if (typeof baseUrl === 'string' && baseUrl.trim() && !isCanonicalAiBaseUrl(baseUrl.trim())) {
        return failure(400, 'AI_PROVIDER_RECONFIGURATION_REQUIRED', 'URL de IA no permitida.');
      }
      const selectedProvider = typeof providerId === 'string' ? providerId.trim() : '';
      const destination = selectedProvider ? resolveProviderBaseUrl(selectedProvider)
        : (typeof baseUrl === 'string' && baseUrl.trim()) || AI_CONFIG.BASE_URL;
      let key: string;
      if (useSavedKey === true) {
        if (apiKey !== undefined) return failure(400, 'AI_API_KEY_MASKED', 'Verificá la clave guardada sin enviar otra clave.');
        let saved;
        try { saved = await getAiConfig(); }
        catch { return failure(400, 'AI_NOT_CONFIGURED', 'No hay una clave de API guardada para verificar.'); }
        if (saved.baseUrl !== destination) {
          return failure(400, 'AI_KEY_REQUIRED_FOR_PROVIDER_CHANGE', 'Ingresá la clave propia del nuevo proveedor.');
        }
        key = saved.apiKey;
      } else {
        if (typeof apiKey !== 'string' || !apiKey.trim()) {
          return failure(400, 'AI_NOT_CONFIGURED', 'Ingresá tu clave de API.');
        }
        if (isMaskedKeyPayload(apiKey)) {
          return failure(400, 'AI_API_KEY_MASKED', 'Ingresá tu clave completa o verificá la clave guardada.');
        }
        key = apiKey.trim();
      }
      const selectedModel = typeof model === 'string' && model.trim() ? model.trim()
        : resolveProviderDefaultModel(selectedProvider) || AI_CONFIG.DEFAULT_MODEL;
      const response = await safeFetch(destination + '/chat/completions', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json',
          'HTTP-Referer': process.env.NEXT_PUBLIC_APP_URL || 'http://localhost:3000' },
        body: JSON.stringify(prepareAiRequestBody(destination, {
          model: selectedModel, messages: [{ role: 'user', content: 'Responde solo con la palabra OK.' }], max_tokens: 128,
        })),
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) {
        const errors: Record<number, [number, string, string]> = {
          400: [400, 'AI_REQUEST_REJECTED', 'El proveedor rechazó la solicitud. Revisá el modelo y sus parámetros.'],
          401: [401, 'AI_AUTHENTICATION_FAILED', 'El proveedor no aceptó la clave de API.'],
          402: [402, 'AI_CREDITS_REQUIRED', 'El proveedor requiere saldo o facturación habilitada.'],
          403: [403, 'AI_PERMISSION_DENIED', 'La cuenta no tiene permisos para usar este modelo.'],
          404: [404, 'AI_MODEL_NOT_FOUND', 'El modelo no está disponible. Revisá su identificador y acceso.'],
          429: [429, 'AI_RATE_LIMITED', 'El proveedor alcanzó un límite de solicitudes o cuota. Reintentá más tarde.'],
        };
        const [status, code, message]: [number, string, string] = errors[response.status]
          ?? [502, 'AI_PROVIDER_UNAVAILABLE', 'El proveedor no pudo responder. Reintentá más tarde.'];
        return failure(status, code, message);
      }
      const data = await response.json().catch(() => null);
      const content = data?.choices?.[0]?.message?.content;
      if (typeof content !== 'string' || !content.trim()) {
        return failure(502, 'AI_EMPTY_RESPONSE', 'El proveedor no devolvió contenido utilizable. Probá otro modelo.');
      }
      return NextResponse.json({ success: true, model: selectedModel });
    } catch (error) {
      if (error instanceof AiProviderReconfigurationError) {
        return failure(400, error.code, 'Elegí uno de los proveedores soportados.');
      }
      const timeout = error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name);
      return failure(timeout ? 504 : 502, timeout ? 'AI_TIMEOUT' : 'AI_CONNECTION_FAILED',
        timeout ? 'El proveedor tardó demasiado en responder.' : 'No se pudo conectar con el proveedor de IA.');
    }
  },
  { requireMembership: false },
);
