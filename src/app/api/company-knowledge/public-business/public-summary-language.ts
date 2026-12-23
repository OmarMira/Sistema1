const spanishMarkers = (value: string) => value.match(/\b(?:el|la|los|las|del|de|una|para|con|por|que|sus|est[aá]|ofrece)\b/giu)?.length ?? 0;
const englishMarkers = (value: string) => value.match(/\b(?:the|and|is|are|its|of|for|to|with|which|within|offers|provides)\b/gi)?.length ?? 0;

export async function spanishPublicSummary(source: string | undefined): Promise<string> {
  const text = source?.trim() ?? '';
  if (!text) return '';
  if (spanishMarkers(text) >= 2 && spanishMarkers(text) > englishMarkers(text)) return text;
  if (new TextEncoder().encode(text).length > 500) return '';
  const url = new URL('https://api.mymemory.translated.net/get');
  // Only the already-public excerpt, never the queried name, movement or account.
  url.search = new URLSearchParams({ q: text, langpair: 'en|es' }).toString();
  try {
    const response = await fetch(url, { cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(3500) });
    if (!response.ok) return '';
    const data = await response.json();
    if (Number(data?.responseStatus) !== 200 || typeof data?.responseData?.translatedText !== 'string') return '';
    const translated = data.responseData.translatedText.replace(/<[^>]*>/g, '').trim();
    return translated.length <= 420 && translated !== text && spanishMarkers(translated) > englishMarkers(translated) ? translated : '';
  } catch {
    return '';
  }
}
