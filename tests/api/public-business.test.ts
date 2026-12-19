import { afterEach, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
vi.mock('@/lib/api-handler', () => ({ apiHandler: (handler: unknown) => handler }));
vi.mock('@/lib/context-storage', () => ({ requireCompanyContext: () => ({ companyId: 'local-company' }) }));
vi.mock('@/lib/rbac', () => ({ requireCompanyRole: vi.fn() }));
vi.mock('@/lib/module-entitlement-guard', () => ({ requireModuleEntitlement: vi.fn() }));
vi.mock('@/app/api/company-knowledge/public-business/public-web', () => ({ searchPublicBusiness: vi.fn() }));
import { searchPublicBusiness } from '@/app/api/company-knowledge/public-business/public-web';
import { POST } from '@/app/api/company-knowledge/public-business/route';

const request = (body: object) => new NextRequest('http://localhost/api/company-knowledge/public-business', { method: 'POST', body: JSON.stringify(body) });
vi.mocked(searchPublicBusiness).mockResolvedValue([]);
afterEach(() => { vi.unstubAllGlobals(); vi.mocked(searchPublicBusiness).mockReset().mockResolvedValue([]); });

it.each([{ publicName: 'Bank ID: 12345' }, { publicName: 'Example Company', movement: 'sample' }])('blocks sensitive or extra fields before any public request', async (body) => {
  const fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  expect((await POST(request(body), { params: Promise.resolve({}) })).status).toBe(400);
  expect(fetchMock).not.toHaveBeenCalled();
  expect(searchPublicBusiness).not.toHaveBeenCalled();
});

it.each(['Example Person', 'host.internal', 'example.com/REF'])('does not send automatic search text that is not a public domain: %s', async publicName => {
  const fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  const result = await POST(request({ publicName }), { params: Promise.resolve({}) });
  expect(result.status).toBe(400);
  expect(searchPublicBusiness).not.toHaveBeenCalled();
  expect(fetchMock).not.toHaveBeenCalled();
});

it('searches a group label without sending its slash suffix or numeric reference', async () => {
  const fetchMock = vi.fn(async (_url: URL) => Response.json({ query: { search: [
    { title: 'Unrelated topic', pageid: 24, snippet: 'No match' },
    { title: 'Example Finance', pageid: 42, snippet: 'Vehicle financing' },
  ] } }));
  vi.stubGlobal('fetch', fetchMock);
  const res = await POST(request({ publicName: 'Example Finance 123/ABC', manual: true }), { params: Promise.resolve({}) });
  expect(fetchMock.mock.calls[0]?.[0].searchParams.get('srsearch')).toBe('Example Finance');
  expect(await res.json()).toEqual({ candidates: [{ name: 'Example Finance', summary: 'Vehicle financing', url: 'https://en.wikipedia.org/?curid=42' }] });
});

it('uses a source in the interface language', async () => {
  const fetchMock = vi.fn(async (_url: URL) => Response.json({ query: { search: [{ title: 'Ejemplo', pageid: 7, snippet: 'Financiera de vehículos' }] } }));
  vi.stubGlobal('fetch', fetchMock);
  const req = new NextRequest('http://localhost/api/company-knowledge/public-business', {
    method: 'POST', headers: { 'x-locale': 'es' }, body: JSON.stringify({ publicName: 'Ejemplo', manual: true }),
  });
  const res = await POST(req, { params: Promise.resolve({}) });
  expect(fetchMock.mock.calls[0]?.[0].origin).toBe('https://es.wikipedia.org');
  expect(await res.json()).toEqual({ candidates: [{ name: 'Ejemplo', summary: 'Financiera de vehículos', url: 'https://es.wikipedia.org/?curid=7' }] });
});

it('only sends a commercial name to the fixed public endpoint and returns proposals', async () => {
  const fetchMock = vi.fn(async (_url: URL) => Response.json({ query: { search: [{ title: 'Example Company', pageid: 42, snippet: '<b>Example</b> content' }] } }));
  vi.stubGlobal('fetch', fetchMock);
  const res = await POST(request({ publicName: 'Example Company', manual: true }), { params: Promise.resolve({}) });
  expect(res.status).toBe(200);
  const [url] = fetchMock.mock.calls[0]!;
  expect(url.origin).toBe('https://en.wikipedia.org');
  expect(url.searchParams.get('srsearch')).toBe('Example Company');
  expect(url.href).not.toContain('local-company');
  expect(await res.json()).toEqual({ candidates: [{ name: 'Example Company', summary: 'Example content', url: 'https://en.wikipedia.org/?curid=42' }] });
});

it('uses the domain as a clue without choosing a merely similar title', async () => {
  const fetchMock = vi.fn(async (url: URL) => url.searchParams.get('prop') === 'extlinks'
    ? Response.json({ query: { pages: [
        { pageid: 12, extlinks: [{ url: 'https://example.com.other.test/' }, { url: 'https://example.com/festival' }] },
        { pageid: 42, extlinks: [{ url: 'https://www.example.com/' }] },
      ] } })
    : Response.json({ query: { search: [
        { title: 'Example Festival', pageid: 12, snippet: 'Unrelated' },
        { title: 'Example', pageid: 42, snippet: 'Passenger transport platform' },
      ] } }));
  vi.stubGlobal('fetch', fetchMock);
  const res = await POST(request({ publicName: 'EXAMPLE.COM' }), { params: Promise.resolve({}) });
  expect(fetchMock.mock.calls[0]?.[0].searchParams.get('srsearch')).toBe('EXAMPLE.COM');
  expect(fetchMock.mock.calls[1]?.[0].searchParams.get('elquery')).toBe('example.com');
  expect(await res.json()).toEqual({ candidates: [{ name: 'Example', summary: 'Passenger transport platform', url: 'https://en.wikipedia.org/?curid=42' }] });

});

it('prioritizes supported web results without contacting Wikipedia', async () => {
  const fetchMock = vi.fn();
  vi.stubGlobal('fetch', fetchMock);
  const match = { name: 'Example Finance', summary: 'Provides vehicle financing', url: 'https://examplefinance.test/' };
  vi.mocked(searchPublicBusiness).mockResolvedValue([match]);
  const res = await POST(request({ publicName: 'Example Finance', manual: true }), { params: Promise.resolve({}) });
  expect(await res.json()).toEqual({ candidates: [match] });
  expect(searchPublicBusiness).toHaveBeenCalledWith('Example Finance', '');
  expect(fetchMock).not.toHaveBeenCalled();
});

it('returns no result when both sources have no supporting evidence', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ query: { search: [] } })));
  vi.mocked(searchPublicBusiness).mockResolvedValue([]);
  const res = await POST(request({ publicName: 'Observed Finance', manual: true }), { params: Promise.resolve({}) });
  expect(await res.json()).toEqual({ candidates: [] });
});

it('returns an abbreviation only with corroborating public sources, without using a paid key', async () => {
  const { searchPublicBusiness: actual } = await vi.importActual<typeof import('@/app/api/company-knowledge/public-business/public-web')>('@/app/api/company-knowledge/public-business/public-web');
  const results = [
    { title: 'Northwest Cedar Finance - About', url: 'https://nwcf.example/about', content: 'Northwest Cedar Finance offers retail financing for vehicle purchases.' },
    { title: 'About us', url: 'https://partner.test/overview', content: 'Northwest Cedar Finance is a vehicle financing company.' },
  ];
  const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ results }));
  vi.stubGlobal('fetch', fetchMock);
  expect(await actual('NWCEDAR FIN', '')).toEqual([{ name: 'Northwest Cedar Finance', summary: results[1].content, url: results[1].url }]);
  const [url, init] = fetchMock.mock.calls[0]!;
  expect(url).toBe('https://api.tavily.com/search');
  expect(new Headers(init.headers).get('X-Tavily-Access-Mode')).toBe('keyless');
  expect(new Headers(init.headers).has('Authorization')).toBe(false);
  results.pop();
  expect(await actual('NWCEDAR FIN', '')).toEqual([]);
});

it('falls back when keyless search reaches its limit instead of switching to paid search', async () => {
  const { searchPublicBusiness: actual } = await vi.importActual<typeof import('@/app/api/company-knowledge/public-business/public-web')>('@/app/api/company-knowledge/public-business/public-web');
  const fetchMock = vi.fn(async () => new Response(null, { status: 429 }));
  vi.stubGlobal('fetch', fetchMock);
  expect(await actual('Example Company', '')).toEqual([]);
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it.each([true, false])('shows a public description in the chosen language without leaking the English excerpt to the display (%s)', async available => {
  const original = 'Example Finance provides financing for vehicles in the United States.';
  const spanish = 'Example Finance ofrece financiación para vehículos en Estados Unidos.';
  const source = 'https://examplefinance.test/about';
  vi.mocked(searchPublicBusiness).mockResolvedValue([{ name: 'Example Finance', summary: original, url: source }]);
  const fetchMock = vi.fn(async (_url: URL) => available
    ? Response.json({ responseStatus: 200, responseData: { translatedText: spanish } })
    : new Response(null, { status: 429 }));
  vi.stubGlobal('fetch', fetchMock);
  const req = new NextRequest('http://localhost/api/company-knowledge/public-business', {
    method: 'POST', headers: { 'x-locale': 'es' }, body: JSON.stringify({ publicName: 'EXFIN/REF12', manual: true }),
  });
  const res = await POST(req, { params: Promise.resolve({}) });
  expect(await res.json()).toEqual({ candidates: [{ name: 'Example Finance', summary: available ? spanish : '', sourceSummary: original, url: source }] });
  const translationUrl = fetchMock.mock.calls[0]?.[0];
  expect(translationUrl?.searchParams.get('q')).toBe(original);
  expect(translationUrl?.href).not.toContain('REF12');
});
