import { test, expect } from '@playwright/test';

/**
 * Credentials and the GL account come from `scripts/e2e-seed.mjs`; these
 * defaults must stay in sync with that script.
 */
const EMAIL = (process.env.E2E_EMAIL || 'e2e-owner@accountexpress.test').trim().toLowerCase();
const PASSWORD = process.env.E2E_PASSWORD || 'E2ePassw0rd!';
const COMPANY_NAME = process.env.E2E_COMPANY_NAME || 'E2E Fixture Co';
const GL_ACCOUNT_NAME = process.env.E2E_GL_ACCOUNT_NAME || 'Gastos E2E';

test('entra por el login real y el flujo de regla revisada ofrece sus tres acciones', async ({
  page,
}) => {
  // Failure diagnostics only: silent while the page renders, and the two events
  // that actually explain a blank screen when it does not.
  page.on('pageerror', (e) => console.log('[pageerror]', e.message));
  page.on('requestfailed', (r) => console.log('[reqfail]', r.url(), r.failure()?.errorText));
  // The only third-party hop is the LLM that parses the rule text; stub just
  // that endpoint so no API key is needed. Everything after it (bank-rule
  // creation, the reviewed lifecycle) runs against the real disposable DB.
  await page.route('**/api/ai-assistant', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        reply: 'Regla lista para guardar.',
        isComplete: true,
        parsedRule: {
          name: 'Regla E2E de prueba',
          conditions: [{ field: 'description', operator: 'contains', value: 'E2E-PATTERN' }],
          transactionDirection: 'debit',
          glAccountName: GL_ACCOUNT_NAME,
          priority: 10,
          confidence: 0.9,
        },
      }),
    });
  });

  // Landing (unauthenticated default view) → login form.
  await page.goto('/');
  await page.getByRole('button', { name: 'Iniciar Sesión' }).first().click();

  await page.getByLabel('Correo electrónico').fill(EMAIL);
  await page.getByLabel('Contraseña', { exact: true }).fill(PASSWORD);
  await page.getByRole('button', { name: 'Iniciar Sesión' }).click();

  // Inside the app: the session's company is offered for selection.
  await page.getByRole('button', { name: COMPANY_NAME }).click();

  // App shell is up: the assistant entry point lives in the sidebar.
  await page.getByRole('button', { name: 'Asistente IA' }).click();
  await expect(page.getByRole('heading', { name: 'Asistente IA' })).toBeVisible();

  // Reviewed-rule lifecycle lives on the rule-builder tab and only exists once
  // the rule has been saved as a draft.
  await page.getByRole('button', { name: 'Crear Regla', exact: true }).click();
  const ruleInput = page.locator('textarea');
  await ruleInput.fill('Si la transacción contiene "E2E-PATTERN" asignar a "Gastos E2E"');
  await ruleInput.press('Enter');
  await page.getByRole('button', { name: 'Guardar Regla' }).click();
  await expect(page.getByText('Regla creada como borrador')).toBeVisible();

  // The strip offers all three reviewed actions. "Aplicar" is never clicked:
  // this test only proves the reviewed flow is reachable from a real session.
  await expect(page.getByRole('button', { name: 'Vista previa' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Activar' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Aplicar' })).toBeVisible();
});
