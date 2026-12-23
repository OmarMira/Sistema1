// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { AIAssistantModal } from '@/components/spa/AIAssistantModal';

const state = vi.hoisted(() => ({
  activeCompany: { id: 'tenant-fixture' } as { id: string } | null,
  aiAssistantOpen: true,
  setAiAssistantOpen: vi.fn(),
}));
vi.mock('@/store/auth-store', () => ({ useAuthStore: (pick: (value: typeof state) => unknown) => pick(state) }));
vi.mock('@/store/language-store', () => ({ useLanguageStore: (pick: (value: unknown) => unknown) => pick({ t: (key: string) => key }) }));
vi.mock('@/components/assistant/ChatView', () => ({ ChatView: () => null }));
vi.mock('@/components/assistant/RuleView', () => ({ RuleView: (p: any) => <div>
  <button onClick={() => p.setParsedRule({
    name:'Synthetic', conditions:[{field:'description',operator:'contains',value:'SYNTHETIC'}],
    transactionDirection:'debit',glAccountName:'Synthetic expense',priority:10,
  })}>Fill draft fixture</button>
  <button disabled={!p.parsedRule} onClick={p.handleSaveRule}>Save draft fixture</button>
  {p.createdRuleId && <>
    <button onClick={p.onReviewPreview}>Request preview</button>
    <button onClick={p.onReviewActivate}>Activate reviewed rule</button>
    <button onClick={p.onReviewApply}>Apply reviewed rule</button>
    <output>{p.reviewPreview?.previewSnapshot}</output>
    <output>{String(p.reviewActivated)}</output>
    <output>{String(p.reviewApplied)}</output>
  </>}
</div> }));
afterEach(() => { cleanup(); vi.unstubAllGlobals(); state.activeCompany = { id: 'tenant-fixture' }; });

it('sends the active company for preview, activation, apply and stale-preview retry; no company never posts', async () => {
  const first = 'a'.repeat(64), updated = 'b'.repeat(64);
  const preview = (previewSnapshot: string, id: string) => ({
    previewSnapshot, period:'2026-01', totalCount:1, totalAmount:-12, remaining:0,
    matchedRules:[{ id:'rule-fixture',name:'Synthetic',txIds:[id] }],
    movements:[{id,amount:-12,date:'2026-01-15',description:'Synthetic expense'}],
  });
  const requests: Array<[string, unknown]> = [];
  let applies = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string, request?: RequestInit) => {
    if (url.startsWith('/api/accounts?')) return Response.json({ accounts:[{id:'gl-fixture',name:'Synthetic expense'}] });
    if (url.startsWith('/api/ai-assistant?')) return Response.json({ messages:[] });
    const body = JSON.parse(String(request?.body ?? '{}'));
    if (url === '/api/ai-assistant') {
      expect(body).toEqual({ message: 'Hola', mode: 'chat', companyId: 'tenant-fixture', isWarmup: true });
      return Response.json({});
    }
    if (url === '/api/bank-rules') {
      expect(body).toMatchObject({ companyId: 'tenant-fixture', glAccountId: 'gl-fixture', isActive: false });
      return Response.json({data:{id:'rule-fixture'}},{status:201});
    }
    requests.push([url,body]);
    if (url.endsWith('/apply-preview')) return Response.json(preview(first,'movement-old'));
    if (url.endsWith('/activate')) return Response.json({ twinInactiveRules:[] });
    if (url.endsWith('/apply') && applies++ === 0) return Response.json({status:'STALE_PREVIEW',preview:preview(updated,'movement-current')});
    if (url.endsWith('/apply')) return Response.json({status:'APPLIED',appliedCount:1});
    throw new Error('Unexpected request');
  }));

  const view = render(<AIAssistantModal />);
  fireEvent.click(screen.getByRole('button',{name:'aiAssistant.createRule'}));
  fireEvent.click(screen.getByRole('button',{name:'Fill draft fixture'}));
  fireEvent.click(screen.getByRole('button',{name:'Save draft fixture'}));
  await screen.findByRole('button',{name:'Request preview'});
  fireEvent.click(screen.getByRole('button',{name:'Request preview'}));
  await screen.findByText(first);
  fireEvent.click(screen.getByRole('button',{name:'Activate reviewed rule'}));
  await waitFor(() => expect(requests).toHaveLength(2));
  fireEvent.click(screen.getByRole('button',{name:'Apply reviewed rule'}));
  await screen.findByText(updated);
  fireEvent.click(screen.getByRole('button',{name:'Apply reviewed rule'}));
  await waitFor(() => expect(requests).toEqual([
    ['/api/bank-rules/rule-fixture/apply-preview',{ companyId:'tenant-fixture' }],
    ['/api/bank-rules/rule-fixture/activate',{ companyId:'tenant-fixture' }],
    ['/api/bank-rules/rule-fixture/apply',{ companyId:'tenant-fixture', reviewedTxIds:['movement-old'],period:'2026-01',previewSnapshot:first }],
    ['/api/bank-rules/rule-fixture/apply',{ companyId:'tenant-fixture', reviewedTxIds:['movement-current'],period:'2026-01',previewSnapshot:updated }],
  ]));
  state.activeCompany = null;
  view.rerender(<AIAssistantModal />);
  fireEvent.click(screen.getByRole('button',{name:'aiAssistant.createRule'}));
  for (const name of ['Request preview','Activate reviewed rule','Apply reviewed rule']) {
    fireEvent.click(screen.getByRole('button',{name}));
  }
  expect(requests).toHaveLength(4);
});
