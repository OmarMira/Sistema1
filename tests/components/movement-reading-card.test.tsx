// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import MovementReadingPage from '@/app/entender-movimiento/page';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const examples = [
  ['12 jun · PAGO TARJETA', 'Salida · $820', 'Posible pago de tarjeta', 'La descripción y la dirección coinciden con un pago de tarjeta que confirmaste para esta cuenta.'],
  ['11 jun · TRANSFERENCIA', 'Salida · $240', 'Hay más de una explicación', 'La misma descripción figura en movimientos con explicaciones distintas. No se eligió ninguna.'],
  ['10 jun · ABONO TARJETA', 'Entrada · $80', 'El dinero entró, no salió', 'Una explicación de pago anterior corresponde a una salida. No se usó para esta entrada.'],
  ['9 jun · DÉBITO 074', 'Salida · $35', 'Sin coincidencia exacta', 'No hay una explicación autorizada que coincida con este movimiento.'],
] as const;

it('labels the Spanish pilot as fictional and has no controls to edit or submit data', () => {
  const { container } = render(<MovementReadingPage />);
  const main = screen.getByRole('main');

  expect(main.closest('[lang]')).toHaveAttribute('lang', 'es');
  expect(screen.getByText('AccountExpress · Actividad bancaria')).toBeInTheDocument();
  expect(within(main).getByText('PROTOTIPO · DATOS FICTICIOS')).toBeInTheDocument();
  expect(within(main).getByRole('heading', { level: 1, name: 'Movimientos' })).toBeInTheDocument();
  expect(within(main).getByText('Abrí un movimiento para ver qué se puede explicar con la evidencia disponible.')).toBeInTheDocument();
  expect(container.querySelector('form, input, button, a, select, textarea')).not.toBeInTheDocument();
});

it('keeps four explanations independently collapsible and each disclosure keyboard-focusable, without requests', async () => {
  const fetch = vi.fn();
  vi.stubGlobal('fetch', fetch);
  const user = userEvent.setup();
  const { container } = render(<MovementReadingPage />);
  const disclosures = [...container.querySelectorAll('summary')];
  const rows = disclosures.map((summary) => summary.closest('details'));

  expect(disclosures).toHaveLength(4);
  expect(rows.map((row) => row?.open)).toEqual([true, false, false, false]);

  for (const [index, [label, amount, heading, description]] of examples.entries()) {
    const summary = disclosures[index];
    await user.tab();
    expect(summary).toHaveFocus();
    expect(within(summary).getByText(label)).toBeInTheDocument();
    expect(within(summary).getByText(amount)).toBeInTheDocument();
    expect(within(summary).getByText('Entender movimiento')).toBeInTheDocument();
    if (index > 0) await user.click(summary);
    const explanation = within(rows[index]!);
    expect(explanation.getByRole('heading', { level: 2, name: heading })).toBeVisible();
    expect(explanation.getByText(description)).toBeVisible();
    expect(explanation.getByText('EXPLICACIÓN · SOLO LECTURA')).toBeVisible();
    expect(explanation.getByText('La clasificación no cambia.')).toBeVisible();
  }

  expect(rows.map((row) => row?.open)).toEqual([true, true, true, true]);
  await user.click(disclosures[1]);
  expect(rows.map((row) => row?.open)).toEqual([true, false, true, true]);
  expect(fetch).not.toHaveBeenCalled();
});
