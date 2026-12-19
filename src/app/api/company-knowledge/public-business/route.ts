import { NextRequest, NextResponse } from 'next/server';
import { apiHandler } from '@/lib/api-handler';
import { requireCompanyContext } from '@/lib/context-storage';
import { requireCompanyRole } from '@/lib/rbac';
import { requireModuleEntitlement } from '@/lib/module-entitlement-guard';
import { searchPublicBusiness } from './public-web';
import { spanishPublicSummary } from './public-summary-language';
import { publicBusinessDomain } from '@/lib/services/public-business-domain';

const normalizedWords = (value: string) => value.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

const plainSummary = (value: string) => value.replace(/<[^>]*>/g, '').trim().slice(0, 240);
const mentions = (value: string, query: string) => (' ' + normalizedWords(value) + ' ').includes(' ' + query + ' ');

// Automatic queries are domain-only. Names require an explicit commercial search.
export const POST = apiHandler(async (request: NextRequest) => {
  const { companyId } = requireCompanyContext();
  await requireCompanyRole(companyId, ['company_admin']);
  await requireModuleEntitlement('banking');
  const body = await request.json().catch(() => null);
  const label = typeof body?.publicName === 'string' ? body.publicName.trim() : '';
  // Dismiss trailing references after a delimiter or a separate numeric suffix,
  // without assigning meaning to a particular bank or name.
  const manual = body?.manual === true;
  const name = manual ? label.split('/')[0].replace(/\s+\d+$/, '').trim() : label;
  const domain = publicBusinessDomain(name);
  if (!body || Object.keys(body).length !== (manual ? 2 : 1) || name.length > 80 ||
      (!domain && (!manual || !/^[\p{L}][\p{L}\p{M} &''.-]{1,79}$/u.test(name)))) {
    return NextResponse.json({ error: 'Expected only a public business name' }, { status: 400 });
  }

  const webMatch = await searchPublicBusiness(domain || name, domain);
  const spanish = /^es(?:-|$)/i.test(request.headers.get('x-locale') ?? '');
  if (webMatch.length) {
    const candidates = spanish ? await Promise.all(webMatch.map(async match => ({
      ...match, sourceSummary: match.summary, summary: await spanishPublicSummary(match.summary),
    }))) : webMatch;
    return NextResponse.json({ candidates });
  }

  const origin = spanish
    ? 'https://es.wikipedia.org'
    : 'https://en.wikipedia.org';
  const url = new URL('/w/api.php', origin);
  url.search = new URLSearchParams({
    action: 'query', list: 'search', format: 'json', formatversion: '2',
    srnamespace: '0', srlimit: '4', srprop: 'snippet', srsearch: name,
  }).toString();
  const query = normalizedWords(domain || name);

  let wikipediaAvailable = false;
  try {
    const wikiOptions = {
      cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { Accept: 'application/json', 'User-Agent': 'Sistema1/1.0 (business identity lookup; https://github.com/OmarMira/Sistema1)' },
    } as const;
    const response = await fetch(url, wikiOptions);
    if (!response.ok) throw new Error('Public lookup unavailable');
    const data = await response.json();
    if (!Array.isArray(data?.query?.search)) throw new Error('Invalid public lookup response');
    wikipediaAvailable = true;
    const candidates = data.query.search.slice(0, 4).flatMap((entry: { title?: unknown; pageid?: unknown; snippet?: unknown }) => {
      if (typeof entry?.title !== 'string' || !entry.title.trim() || !Number.isSafeInteger(entry.pageid)) return [];
      const summary = typeof entry.snippet === 'string' ? plainSummary(entry.snippet) : '';
      if (!query || (!domain && ![entry.title, summary].some(value => mentions(value, query)))) return [];
      return [{ id: entry.pageid, result: {
        name: entry.title.trim().slice(0, 160),
        summary,
        url: new URL('/?curid=' + String(entry.pageid), origin).href,
      } }];
    });
    if (domain && candidates.length) {
      // A brand-like title is not enough: require a link to the site's homepage.
      const linksUrl = new URL('/w/api.php', origin);
      linksUrl.search = new URLSearchParams({
        action: 'query', prop: 'extlinks', format: 'json', formatversion: '2',
        pageids: candidates.map((candidate: { id: number }) => candidate.id).join('|'),
        elquery: domain, elprotocol: 'https', ellimit: '50',
      }).toString();
      const linksResponse = await fetch(linksUrl, wikiOptions);
      if (!linksResponse.ok) throw new Error('Public domain check unavailable');
      const links = await linksResponse.json();
      if (!Array.isArray(links?.query?.pages)) throw new Error('Invalid public domain response');
      const matchingIds = new Set(links.query.pages.filter((page: { extlinks?: unknown }) =>
        Array.isArray(page?.extlinks) && page.extlinks.some((item: { url?: unknown }) => {
          const link = typeof item?.url === 'string' ? URL.parse(item.url) : null;
          return link?.protocol === 'https:' && !link.username && !link.password && !link.port
            && link.pathname === '/' && link.hostname.toLowerCase().replace(/^www\./, '') === domain;
        }),
      ).map((page: { pageid: number }) => page.pageid));
      const supported = candidates.filter((candidate: { id: number }) => matchingIds.has(candidate.id));
      if (supported.length === 1) return NextResponse.json({ candidates: [supported[0].result] });
    } else if (candidates.length) {
      return NextResponse.json({ candidates: candidates.map((candidate: { result: unknown }) => candidate.result) });
    }
  } catch {
    // The configured web search can still supply evidence.
  }

  return wikipediaAvailable
    ? NextResponse.json({ candidates: [] })
    : NextResponse.json({ error: 'Public lookup unavailable' }, { status: 502 });
});
