// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import AiConfigTab from '@/components/spa/settings/AiConfigTab';
import { AI_PROVIDERS } from '@/lib/constants/ai-config';
vi.mock('@/store/language-store', () => ({ useLanguageStore: (select: any) => select({
  language: 'es', t: (key: string) => ({ 'aiAssistant.verifyConnection': 'Verificar conexión', 'aiAssistant.saveAndActivate': 'Guardar y activar' }[key] || key),
}) }));
const fetchMock = vi.fn();
const reply = (data: unknown, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => data });
let saved: Record<string, unknown>;
let verification: ReturnType<typeof reply>;
beforeEach(() => {
  localStorage.clear(); vi.clearAllMocks();
  saved = { isSaved: false }; verification = reply({ success: true });
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) =>
    url.endsWith('/verify') ? verification : !init ? reply(saved) : reply({ success: true }));
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
async function form() {
  render(<AiConfigTab />);
  await waitFor(() => expect(fetchMock).toHaveBeenCalled());
  return { provider: await screen.findByLabelText('Proveedor de IA'), key: screen.getByLabelText('Clave de API'), model: screen.getByLabelText('Modelo') };
}
const verify = () => fireEvent.click(screen.getByRole('button', { name: 'Verificar conexión' }));
const save = () => fireEvent.click(screen.getByRole('button', { name: 'Guardar y activar' }));
it('allows a model choice and clears key/verification on provider switch', async () => {
  const fields = await form();
  fireEvent.change(fields.key, { target: { value: 'synthetic-key' } });
  fireEvent.change(fields.model, { target: { value: 'custom-model' } });
  expect(fields.model).toHaveValue('custom-model');
  fireEvent.click(screen.getByRole('button', { name: 'Usar modelo recomendado' }));
  expect(fields.model).toHaveValue('openrouter/free');
  expect(fields.key).toHaveValue('synthetic-key');
  verify(); await screen.findByText(/Conexión verificada/);
  fireEvent.change(fields.provider, { target: { value: 'google' } });
  expect(fields.key).toHaveValue('');
  expect(fields.model).toHaveValue(AI_PROVIDERS.find(p => p.id === 'google')!.defaultModel);
  expect(screen.queryByText(/Conexión verificada/)).not.toBeInTheDocument();
});
it('does not save or declare a valid key after rate limiting', async () => {
  verification = reply({ success: false, code: 'AI_RATE_LIMITED' }, 429);
  const fields = await form(); fireEvent.change(fields.key, { target: { value: 'synthetic-key' } });
  save();
  expect(await screen.findByRole('alert')).toHaveTextContent(/límite/i);
  expect(fetchMock.mock.calls.filter(([url, init]) => url === '/api/config/ai' && init?.method === 'POST')).toHaveLength(0);
  expect(screen.queryByText(/Conexión verificada/)).not.toBeInTheDocument();
});
it('verifies an edited model using saved same-provider key without sending the mask', async () => {
  saved = { isSaved: true, apiKey: 'mask...only', providerId: 'openai', model: 'old-custom-model', aiAlive: false };
  const fields = await form();
  await waitFor(() => expect(fields.model).toHaveValue('old-custom-model'));
  fireEvent.change(fields.model, { target: { value: 'gpt-5.4-mini' } }); verify();
  await screen.findByText(/Conexión verificada/);
  const body = JSON.parse(fetchMock.mock.calls.find(([url]) => url.endsWith('/verify'))![1].body);
  expect(body).toEqual({ providerId: 'openai', model: 'gpt-5.4-mini', useSavedKey: true });
});
it('saves the verified selection without repeating the provider call', async () => {
  const fields = await form();
  fireEvent.change(fields.key, { target: { value: 'synthetic-key' } });
  fireEvent.change(fields.model, { target: { value: 'custom-model' } });
  verify(); await screen.findByText(/Conexión verificada/); save();
  await waitFor(() => expect(fetchMock.mock.calls.filter(([url, init]) => url === '/api/config/ai' && init?.method === 'POST')).toHaveLength(1));
  expect(fetchMock.mock.calls.filter(([url]) => url.endsWith('/verify'))).toHaveLength(1);
  const body = JSON.parse(fetchMock.mock.calls.find(([url, init]) => url === '/api/config/ai' && init?.method === 'POST')![1].body);
  expect(body).toMatchObject({ model: 'custom-model', apiKey: 'synthetic-key', providerId: 'openrouter' });
});
it('ignores verification that finishes after the selection changes', async () => {
  let resolve!: (value: unknown) => void;
  const normal = fetchMock.getMockImplementation()!;
  fetchMock.mockImplementation((url, init) => url.endsWith('/verify') ? new Promise(r => { resolve = r; }) : normal(url, init));
  const fields = await form(); fireEvent.change(fields.key, { target: { value: 'synthetic-key' } });
  verify(); fireEvent.change(fields.model, { target: { value: 'changed-model' } });
  await act(async () => { resolve(reply({ success: true })); });
  expect(screen.queryByText(/Conexión verificada/)).not.toBeInTheDocument();
});

it('switches to another saved profile without revealing a key or making a request', async () => {
  saved = { isSaved: true, apiKey: 'mask...only', providerId: 'openrouter', model: 'openrouter/free',
    profiles: [{ providerId: 'deepseek', model: 'deepseek-custom', apiKey: '...' }] };
  const fields = await form();
  await waitFor(() => expect(fields.key).toHaveValue('mask...only'));
  fireEvent.change(fields.provider, { target: { value: 'deepseek' } });
  expect(fields.model).toHaveValue('deepseek-custom');
  expect(fields.key).toHaveValue('...');
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('option', { name: 'OpenRouter (activo)' })).toBeInTheDocument();
});

it('lists both existing and new providers without changing the active configuration', async () => {
  saved = { isSaved: true, providerId: 'openrouter', apiKey: 'mask...only', model: 'openrouter/free' };
  const fields = await form();
  await waitFor(() => expect(screen.getByRole('option', { name: 'OpenRouter (activo)' })).toBeInTheDocument());
  for (const name of ['Groq', 'Mistral AI', 'Grok (xAI)', 'Cerebras', 'Together AI', 'Fireworks AI']) {
    expect(screen.getByRole('option', { name })).toBeInTheDocument();
  }
  fireEvent.change(fields.provider, { target: { value: 'mistral' } });
  expect(fields.model).toHaveValue('mistral-small-latest');
  expect(fields.key).toHaveValue('');
  expect(screen.getByRole('link', { name: /Abrir Mistral AI/ })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Conectar y activar OpenRouter' })).not.toBeInTheDocument();
  expect(fetchMock).toHaveBeenCalledTimes(1);
});
