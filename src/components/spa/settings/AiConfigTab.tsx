import { useState, useEffect, useRef } from 'react';
import { useLanguageStore } from '@/store/language-store';
import { AI_PROVIDERS, type ProviderId } from '@/lib/constants/ai-config';

function getProviderInstructions(isEn: boolean): Partial<Record<ProviderId, { steps: string[]; link: string; linkLabel: string; keyHint: string }>> {
  return {
    openrouter: {
      steps: isEn
        ? [
            'Sign up at openrouter.ai (free, takes 1 min)',
            'Click "+ New Key" in the top right',
            'Name it (e.g. "My Assistant") and click Create',
            'Copy the generated key (starts with sk-or-v1-...)',
          ]
        : [
            'Registrate en openrouter.ai (es gratis, lleva 1 minuto)',
            'Hacé clic en "+ New Key" arriba a la derecha',
            'Poné un nombre (ej. "Mi Asistente") y hacé clic en Create',
            'Copiá la clave generada (empieza con sk-or-v1-...)',
          ],
      link: 'https://openrouter.ai/keys',
      linkLabel: isEn ? 'Open OpenRouter' : 'Abrir OpenRouter',
      keyHint: 'sk-or-v1-...',
    },
    deepseek: {
      steps: isEn
        ? [
            'Sign up at platform.deepseek.com',
            'Go to API Keys and click "Create new key"',
            'Copy the generated key',
          ]
        : [
            'Registrate en platform.deepseek.com',
            'Andá a API Keys y hacé clic en "Create new key"',
            'Copiá la clave generada',
          ],
      link: 'https://platform.deepseek.com/api_keys',
      linkLabel: isEn ? 'Open DeepSeek' : 'Abrir DeepSeek',
      keyHint: 'sk-...',
    },
    anthropic: {
      steps: isEn
        ? [
            'Sign up at console.anthropic.com',
            'Go to API Keys and click "Create Key"',
            'Copy the generated key',
          ]
        : [
            'Registrate en console.anthropic.com',
            'Andá a API Keys y hacé clic en "Create Key"',
            'Copiá la clave generada',
          ],
      link: 'https://console.anthropic.com/settings/keys',
      linkLabel: isEn ? 'Open Anthropic' : 'Abrir Anthropic',
      keyHint: 'sk-ant-...',
    },
    openai: {
      steps: isEn
        ? [
            'Sign up at platform.openai.com',
            'Go to API Keys and click "Create new secret key"',
            'Copy the generated key',
          ]
        : [
            'Registrate en platform.openai.com',
            'Andá a API Keys y hacé clic en "Create new secret key"',
            'Copiá la clave generada',
          ],
      link: 'https://platform.openai.com/api-keys',
      linkLabel: isEn ? 'Open OpenAI' : 'Abrir OpenAI',
      keyHint: 'sk-...',
    },
    google: {
      steps: isEn
        ? [
            'Go to aistudio.google.com',
            'Click "Get API key" and create a key',
            'Copy the generated key',
          ]
        : [
            'Andá a aistudio.google.com',
            'Hacé clic en "Get API key" y creá una clave',
            'Copiá la clave generada',
          ],
      link: 'https://aistudio.google.com/apikey',
      linkLabel: isEn ? 'Open Google AI Studio' : 'Abrir Google AI Studio',
      keyHint: 'AIza...',
    },
  };
}

export default function AiConfigTab() {
  const language = useLanguageStore((s) => s.language) || 'es';
  const t = useLanguageStore((s) => s.t);
  const isEn = language === 'en';

  const [provider, setProvider] = useState<ProviderId>('openrouter');
  const [apiKey, setApiKey] = useState('');
  const [savedKeyDisplay, setSavedKeyDisplay] = useState<string | null>(null);
  const [activeProvider, setActiveProvider] = useState<ProviderId | null>(null);
  const [profiles, setProfiles] = useState<Partial<Record<ProviderId, {apiKey: string; model: string}>>>({});
  const [model, setModel] = useState<string>(AI_PROVIDERS[0].defaultModel);
  const [status, setStatus] = useState('');
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [configLoading, setConfigLoading] = useState(true);
  const [refresh, setRefresh] = useState(0);
  const [showKey, setShowKey] = useState(false);
  const [isSaved, setIsSaved] = useState(false);
  const [needsReconfiguration, setNeedsReconfiguration] = useState(false);
  const revision = useRef(0);
  const verifiedRevision = useRef<number | null>(null);
  const selectedProvider = AI_PROVIDERS.find(item => item.id === provider)!;
  const recommendation = selectedProvider.defaultModel;
  const instructions = getProviderInstructions(isEn)[provider] ?? {
    steps: isEn ? ['Open the provider console and create an API key for your account.']
      : ['Abrí la consola del proveedor y creá una clave para tu cuenta.'],
    link: 'keyUrl' in selectedProvider ? selectedProvider.keyUrl : '',
    linkLabel: (isEn ? 'Open ' : 'Abrir ') + selectedProvider.name,
    keyHint: isEn ? 'Your API key' : 'Tu clave de API',
  };
  const keyUnchanged = savedKeyDisplay !== null && apiKey.trim() === savedKeyDisplay;

  useEffect(() => {
    let active = true;
    fetch('/api/config/ai').then(res => {
      if (!res.ok) throw new Error('Configuration unavailable');
      return res.json();
    }).then(data => {
      if (!active || revision.current !== 0) return;
      setIsSaved(data.isSaved === true);
      setNeedsReconfiguration(data.needsReconfiguration === true);
      const savedProfiles: typeof profiles = {};
      for (const item of Array.isArray(data.profiles) ? data.profiles : []) {
        const id = AI_PROVIDERS.find(p => p.id === item.providerId)?.id;
        if (id && typeof item.apiKey === 'string' && typeof item.model === 'string') {
          savedProfiles[id] = { apiKey: item.apiKey, model: item.model };
        }
      }
      if (data.isSaved && !data.needsReconfiguration) {
        const selected = AI_PROVIDERS.find(item => item.id === data.providerId);
        if (selected) {
          setProvider(selected.id); setActiveProvider(selected.id);
          if (typeof data.apiKey === 'string' && typeof data.model === 'string') {
            savedProfiles[selected.id] = { apiKey: data.apiKey, model: data.model };
          }
        }
        if (typeof data.apiKey === 'string') { setApiKey(data.apiKey); setSavedKeyDisplay(data.apiKey); }
        if (typeof data.model === 'string' && data.model.trim()) setModel(data.model);
      }
      setProfiles(savedProfiles);
    }).catch(() => {
      if (active) setStatus(isEn ? '❌ Could not load saved settings. Retry before editing.' : '❌ No se pudo cargar la configuración guardada. Reintentá antes de editar.');
    }).finally(() => { if (active) setConfigLoading(false); });
    return () => { active = false; };
  }, [isEn, refresh]);

  function invalidateVerification() {
    revision.current += 1;
    verifiedRevision.current = null;
    setStatus('');
    setLoading(false);
  }

  function handleProviderChange(id: ProviderId) {
    invalidateVerification();
    setProvider(id);
    const profile = profiles[id];
    setModel(profile?.model ?? AI_PROVIDERS.find(item => item.id === id)!.defaultModel);
    setApiKey(profile?.apiKey ?? '');
    setSavedKeyDisplay(profile?.apiKey ?? null);
    setShowKey(false);
  }

  function failureMessage(code: string | undefined, httpStatus?: number) {
    const messages: Record<string, [string, string]> = {
      AI_AUTHENTICATION_FAILED: ['La clave no fue aceptada. Ingresá una clave propia de este proveedor.', 'The key was not accepted. Enter a key for this provider.'],
      AI_PERMISSION_DENIED: ['Tu cuenta no tiene permisos para usar este modelo.', 'Your account cannot access this model.'],
      AI_CREDITS_REQUIRED: ['El proveedor requiere saldo o facturación habilitada.', 'The provider requires credits or enabled billing.'],
      AI_MODEL_NOT_FOUND: ['El modelo no está disponible. Revisá su nombre o usá el recomendado.', 'The model is unavailable. Check its name or use the recommendation.'],
      AI_RATE_LIMITED: ['El proveedor alcanzó un límite de solicitudes o cuota. Reintentá más tarde; la conexión no quedó verificada.', 'The provider reached a request or quota limit. Retry later; the connection is not verified.'],
      AI_REQUEST_REJECTED: ['El proveedor rechazó la solicitud. Revisá el modelo y su configuración.', 'The provider rejected the request. Review the model and its settings.'],
      AI_EMPTY_RESPONSE: ['El proveedor no devolvió contenido utilizable. Probá otro modelo.', 'The provider returned no usable content. Try another model.'],
      AI_PROVIDER_UNAVAILABLE: ['El proveedor no está disponible en este momento. Reintentá más tarde.', 'The provider is currently unavailable. Retry later.'],
      AI_TIMEOUT: ['El proveedor tardó demasiado en responder. Reintentá más tarde.', 'The provider took too long to respond. Retry later.'],
      AI_CONNECTION_FAILED: ['No se pudo conectar con el proveedor. Revisá la conexión y reintentá.', 'Could not connect to the provider. Check your connection and retry.'],
      AI_KEY_REQUIRED_FOR_PROVIDER_CHANGE: ['Ingresá la clave propia del nuevo proveedor.', 'Enter a key for the newly selected provider.'],
      AI_NOT_CONFIGURED: ['Ingresá tu clave de API.', 'Enter your API key.'],
      AI_API_KEY_MASKED: ['Verificá la clave guardada o ingresá una clave completa.', 'Verify the saved key or enter a complete key.'],
      AI_PROVIDER_RECONFIGURATION_REQUIRED: ['Elegí un proveedor soportado y volvé a configurar la conexión.', 'Choose a supported provider and reconfigure the connection.'],
    };
    const fallbackCode = ({ 401: 'AI_AUTHENTICATION_FAILED', 402: 'AI_CREDITS_REQUIRED', 403: 'AI_PERMISSION_DENIED', 404: 'AI_MODEL_NOT_FOUND', 429: 'AI_RATE_LIMITED' } as Record<number, string>)[httpStatus ?? 0];
    const message = messages[code || fallbackCode];
    return '❌ ' + (message ? message[isEn ? 1 : 0] : isEn ? 'Verification failed. Review the provider and model.' : 'No se pudo verificar la conexión. Revisá el proveedor y el modelo.');
  }

  async function verifySelection(version: number) {
    if (!apiKey.trim() || !model.trim()) {
      setStatus(isEn ? '❌ Enter an API key and model.' : '❌ Ingresá una clave de API y un modelo.');
      return false;
    }
    try {
      const response = await fetch('/api/config/ai/verify', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ providerId: provider, model: model.trim(),
          ...(keyUnchanged ? { useSavedKey: true } : { apiKey: apiKey.trim() }) }),
      });
      const data = await response.json();
      if (version !== revision.current) return false;
      if (!response.ok || data.success !== true || data.warning) {
        verifiedRevision.current = null;
        setStatus(failureMessage(data.code, response.status));
        return false;
      }
      verifiedRevision.current = version;
      setStatus(isEn ? '✅ Connection verified for this provider and model.' : '✅ Conexión verificada para este proveedor y modelo.');
      return true;
    } catch {
      if (version === revision.current) setStatus(failureMessage('AI_CONNECTION_FAILED'));
      return false;
    }
  }

  async function handleVerify() {
    const version = revision.current;
    verifiedRevision.current = null;
    setLoading(true); setStatus('');
    try { await verifySelection(version); }
    finally { if (version === revision.current) setLoading(false); }
  }

  async function handleSave() {
    const version = revision.current;
    setLoading(true); setStatus('');
    try {
      if (verifiedRevision.current !== version && !await verifySelection(version)) return;
      if (version !== revision.current) return;
      setSaving(true);
      const response = await fetch('/api/config/ai', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ apiKey: apiKey.trim(), model: model.trim(), providerId: provider }),
      });
      const data = await response.json();
      if (version !== revision.current) return;
      if (!response.ok || data.success !== true) {
        setStatus(failureMessage(data.code, response.status));
        return;
      }
      const normalizedKey = apiKey.trim();
      const mask = keyUnchanged ? normalizedKey : normalizedKey.slice(0, 4) + '...' + normalizedKey.slice(-4);
      setApiKey(mask); setSavedKeyDisplay(mask); setActiveProvider(provider); setShowKey(false);
      setProfiles(previous => ({ ...previous, [provider]: { apiKey: mask, model: model.trim() } }));
      localStorage.setItem('ai_key_saved', 'true');
      setIsSaved(true); setNeedsReconfiguration(false);
      setStatus(isEn ? '✅ Settings saved. AI is ready to test.' : '✅ Configuración guardada. La IA está lista para probar.');
    } catch {
      if (version === revision.current) setStatus(isEn ? '❌ Could not save the settings. Retry.' : '❌ No se pudo guardar la configuración. Reintentá.');
    } finally {
      if (version === revision.current) setLoading(false);
      setSaving(false);
    }
  }

  return (
    <div className="max-w-5xl mx-auto bg-card text-card-foreground rounded-xl shadow-md p-6 border border-border">
      <h2 className="text-2xl font-bold text-foreground mb-1 flex items-center gap-2">
        <span>🤖</span> {t('aiAssistant.configTitle')}
      </h2>
      <p className="text-sm text-muted-foreground mb-6">{t('aiAssistant.configDescription')}</p>

      {needsReconfiguration && (
        <div className="mb-6 p-4 bg-red-50 border border-red-200 rounded-lg text-sm text-red-800">
          {isEn
            ? 'Your saved AI provider is no longer supported. Select one of the allowed providers and save your configuration again.'
            : 'Tu proveedor de IA guardado ya no está permitido. Elegí uno de los proveedores soportados y guardá tu configuración de nuevo.'}
        </div>
      )}

      {!isSaved && (
        <div className="mb-6 p-4 bg-muted border border-border rounded-lg">
          <p className="text-sm font-semibold text-foreground">
            {t('aiAssistant.notConfiguredTitle')}
          </p>
          <p className="text-xs text-muted-foreground mt-1">
            {t('aiAssistant.notConfiguredDesc')}
          </p>
        </div>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Columna izquierda: Instrucciones del proveedor */}
        <div className="lg:col-span-7 space-y-5">
          {/* Proveedor */}
          <div className="p-4 bg-muted rounded-lg border border-border">
            <label className="text-xs font-bold text-foreground uppercase tracking-wider block mb-1.5">
              {isEn ? 'Step 1: Choose your AI provider' : 'Paso 1: Elegí tu proveedor de IA'}
            </label>
            <select
              className="w-full p-2.5 border border-input rounded-lg bg-white text-black focus:ring-2 focus:ring-ring focus:border-transparent text-sm font-medium"
              aria-label={isEn ? 'AI provider' : 'Proveedor de IA'}
              disabled={saving || configLoading}
              value={provider}
              onChange={(e) => handleProviderChange(e.target.value as ProviderId)}
            >
              {AI_PROVIDERS.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}{p.id === activeProvider ? (isEn ? ' (active)' : ' (activo)')
                    : profiles[p.id] ? (isEn ? ' (saved)' : ' (guardado)') : ''}
                </option>
              ))}
            </select>
          </div>

          {provider === 'openrouter' && (
            <div className="space-y-2 rounded-lg border border-border bg-muted p-4">
              <p className="text-sm font-semibold">{isEn ? 'Sign in with OpenRouter' : 'Iniciar sesión con OpenRouter'}</p>
              <p className="text-xs text-muted-foreground">{isEn
                ? 'Authorize OpenRouter for this installation without pasting a key. It will activate the free model; provider limits still apply.'
                : 'Autorizá OpenRouter para esta instalación sin pegar una clave. Se activará el modelo gratuito, con los límites de OpenRouter.'}</p>
              <div className="flex flex-wrap items-center gap-3">
                <form action="/api/config/ai/openrouter" method="post" target="_blank" rel="noopener noreferrer">
                  <button type="submit" disabled={loading || saving || configLoading} className="rounded bg-primary px-3 py-2 text-sm font-semibold text-primary-foreground">
                    {isEn ? 'Connect and activate OpenRouter' : 'Conectar y activar OpenRouter'}
                  </button>
                </form>
                <button type="button" disabled={loading || saving || configLoading} className="text-sm underline"
                  onClick={() => { invalidateVerification(); revision.current = 0; setConfigLoading(true); setRefresh(value => value + 1); }}>
                  {isEn ? 'Refresh connections' : 'Actualizar conexiones'}
                </button>
              </div>
            </div>
          )}

          {/* Instrucciones paso a paso */}
          {instructions.steps.length > 0 && (
            <div className="p-4 bg-primary/15 rounded-lg border border-primary/40">
              <h3 className="font-semibold text-primary-text mb-2 text-sm">
                {isEn ? 'How to get your API key' : 'Cómo obtener tu clave de API'}
              </h3>
              <ol className="text-xs text-primary-text space-y-1.5 mb-4 leading-relaxed list-decimal list-inside">
                {instructions.steps.map((step, i) => (
                  <li key={i}>{step}</li>
                ))}
              </ol>
              <a
                href={instructions.link}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 bg-primary hover:bg-primary/90 text-white text-xs font-semibold px-4 py-2 rounded shadow-sm transition-colors"
              >
                {instructions.linkLabel} ↗
              </a>
            </div>
          )}

          {/* Info del modelo seleccionado */}
          <div className="p-3 bg-warning/15 border border-warning/40 rounded-lg text-xs text-warning">
            <label htmlFor="ai-model" className="block font-semibold mb-2">{isEn ? 'Model' : 'Modelo'}</label>
            <input id="ai-model" value={model} disabled={saving || configLoading}
              onChange={event => { invalidateVerification(); setModel(event.target.value); }}
              className="w-full p-2 border rounded bg-white text-black" autoComplete="off" />
            <p className="mt-2">{isEn ? 'Recommended:' : 'Recomendado:'} {recommendation}</p>
            <button type="button" disabled={saving || configLoading} className="underline mt-2"
              onClick={() => { invalidateVerification(); setModel(recommendation); }}>
              {isEn ? 'Use recommended model' : 'Usar modelo recomendado'}
            </button>
            <p className="mt-2">{isEn ? 'Each provider needs its own API key, model access and quota. Paid models may incur charges.' : 'Cada proveedor necesita su propia clave, acceso al modelo y cuota. Los modelos pagos pueden generar cargos.'}</p>
            {provider === 'openrouter' && model === 'openrouter/free' && (
              <span className="block mt-1 text-warning">
                {isEn
                  ? 'OpenRouter selects an available free model; availability and rate limits vary.'
                  : 'OpenRouter elige un modelo gratuito disponible; la disponibilidad y los límites varían.'}
              </span>
            )}
          </div>
        </div>

        {/* Columna derecha: Key + Botones */}
        <div className="lg:col-span-5 flex flex-col justify-between space-y-5">
          {/* API Key */}
          <div className="p-4 bg-muted rounded-lg border border-border">
            <label className="text-xs font-bold text-foreground uppercase tracking-wider block mb-1.5">
              {provider === 'openrouter'
                ? (isEn ? 'Alternative: use an API key' : 'Alternativa: usar una clave de API')
                : (isEn ? 'Step 2: Use an API key' : 'Paso 2: Usá una clave de API')}
            </label>
            <div className="relative">
              <input
                aria-label={isEn ? 'API key' : 'Clave de API'}
                disabled={saving || configLoading}
                autoComplete="off"
                type={showKey ? 'text' : 'password'}
                className="w-full p-2.5 pr-16 border border-input rounded-lg bg-white text-black focus:ring-2 focus:ring-ring focus:border-transparent text-sm font-mono"
                value={apiKey}
                onChange={(e) => { invalidateVerification(); setApiKey(e.target.value); }}
                placeholder={instructions.keyHint}
              />
              <button
                type="button"
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-xs font-medium text-muted-foreground hover:text-foreground bg-muted hover:bg-muted/70 px-2 py-1 rounded transition-colors"
                onClick={() => setShowKey(!showKey)}
              >
                {showKey ? t('aiAssistant.hide') : t('aiAssistant.show')}
              </button>
            </div>
          </div>

          {/* Botones */}
          <div className="p-4 bg-muted rounded-lg border border-border">
            <label className="text-xs font-bold text-foreground uppercase tracking-wider block mb-3">
              {isEn ? 'Step 3: Verify and activate' : 'Paso 3: Verificá y activá'}
            </label>
            <div className="flex gap-3">
              <button
                disabled={loading || saving || configLoading || !apiKey.trim() || !model.trim()}
                className="flex-1 bg-secondary hover:bg-secondary/70 disabled:opacity-50 text-foreground text-sm font-medium px-4 py-2.5 rounded-lg transition-colors"
                onClick={handleVerify}
              >
                {t('aiAssistant.verifyConnection')}
              </button>
              <button
                disabled={loading || saving || configLoading || !apiKey.trim() || !model.trim()}
                className="flex-1 bg-success hover:bg-success/90 disabled:opacity-50 text-white text-sm font-medium px-4 py-2.5 rounded-lg transition-colors"
                onClick={handleSave}
              >
                {t('aiAssistant.saveAndActivate')}
              </button>
            </div>
          </div>

          {isSaved && <p className="text-xs text-muted-foreground">{isEn ? 'A configuration is saved. Verify any changes before saving.' : 'Hay una configuración guardada. Verificá los cambios antes de guardarlos.'}</p>}

          {/* Status */}
          {status && (
            <div
              role={status.startsWith('✅') ? 'status' : 'alert'}
              className={`p-3 rounded-lg text-sm font-medium border ${
                status.includes('✅')
                  ? 'bg-success/15 border-success/40 text-success-text'
                  : status.includes('⚠️')
                    ? 'bg-warning/15 border-warning/40 text-warning'
                    : 'bg-red-50 border-red-200 text-red-800'
              }`}
            >
              {status}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
