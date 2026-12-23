const words = (text: string) => text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
const hostOf = (url: URL) => url.hostname.replace(/^www\./, '');
const clean = (text: string) => text.replace(/<[^>]*>/g, '').replace(/\[(?:\.{3}|…)\]/gu, ' ').replace(/\s+/g, ' ').trim();

// Match truncated or joined words only if a distinctive full word survives.
function abbreviationMatches(observed: string[], full: string[]) {
  if (full.length < 2 || observed.length < 2 || full.length > 8) return false;
  const joined = observed.join('');
  let states = new Set([0]);
  for (const word of full) {
    const next = new Set<number>();
    for (const state of states) {
      const index = state >> 1;
      const initials = joined.slice(index, index + 2);
      if (initials.length === 2 && word[0] === initials[0] && word.indexOf(initials[1], 1) >= 1) {
        next.add(((index + 2) << 1) | (state & 1));
      }
      for (let length = 2; length <= word.length && joined.startsWith(word.slice(0, length), index); length++) {
        next.add(((index + length) << 1) | ((state & 1) || Number(length === word.length && length >= 4)));
      }
    }
    states = next;
  }
  return states.has((joined.length << 1) | 1);
}

export async function searchPublicBusiness(name: string, domain: string) {
  try {
    const response = await fetch('https://api.tavily.com/search', {
      method: 'POST', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { 'Content-Type': 'application/json', 'X-Tavily-Access-Mode': 'keyless' },
      body: JSON.stringify({ query: name + ' official company website and what the business does', max_results: 6 }),
    });
    if (!response.ok) return [];
    const data = await response.json();
    if (!Array.isArray(data?.results)) return [];
    const entries = data.results.slice(0, 6).flatMap((entry: { title?: unknown; url?: unknown; content?: unknown }) => {
      if (typeof entry?.title !== 'string' || typeof entry.url !== 'string' || typeof entry.content !== 'string') return [];
      const url = URL.parse(entry.url);
      if (url?.protocol !== 'https:' || url.username || url.password || url.port) return [];
      const title = clean(entry.title.split(/\s+(?:[-–—|•])\s+/u)[0]).slice(0, 120);
      const content = clean(entry.content).slice(0, 2000);
      return title && content ? [{ title, url, content }] : [];
    }) as Array<{title: string; url: URL; content: string}>;
    const evidence = (content: string, key: string) => {
      const sentences = content.match(/[^.!?]+[.!?](?=\s|$)/g) ?? [];
      return sentences.find(sentence => sentence.trim().length >= 32 && sentence.trim().length <= 240
        && (' ' + words(sentence).join(' ') + ' ').includes(' ' + key + ' '))?.trim();
    };
    const observed = words(name);
    if (domain) {
      const official = entries.find(entry => hostOf(entry.url) === domain && entry.title);
      return official ? [{ name: official.title, summary: evidence(official.content, words(official.title).join(' ')) ?? official.content.slice(0, 180), url: official.url.href }] : [];
    }
    const candidates = new Map<string, string>();
    for (const entry of entries) {
      const full = words(entry.title);
      const key = full.join(' ');
      if (key && (observed.join(' ') === key || abbreviationMatches(observed, full))) candidates.set(key, entry.title);
    }
    return Array.from(candidates).flatMap(([key, title]) => {
      const reports = entries.flatMap(entry => {
        const summary = evidence(entry.content, key);
        return summary ? [{ ...entry, summary }] : [];
      });
      const distinct = new Set(reports.map(entry => hostOf(entry.url).split('.').slice(-2).join('.')));
      if (distinct.size < 2) return [];
      const ownSite = reports.find(entry => hostOf(entry.url).split('.').slice(-2, -1)[0] === key.replaceAll(' ', ''));
      const source = ownSite ?? reports.find(entry => words(entry.title).join(' ') !== key && !entry.url.pathname.toLowerCase().includes(key.replaceAll(' ', '-'))) ?? reports[0];
      return [{ name: title, summary: source.summary, url: source.url.href }];
    }).slice(0, 3);
  } catch {
    // No retries or paid fallback; Wikipedia remains available.
    return [];
  }
}
