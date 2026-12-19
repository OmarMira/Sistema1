// Syntactic check only: never derive a domain from a name or a bank memo.
export function publicBusinessDomain(value: string): string {
  const host = value.trim().toLowerCase().replace(/^www\./, '');
  if (host.length > 80 || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(host)) return '';
  if (/\.(?:localhost|local|localdomain|internal|test|example|invalid|onion|lan|corp|home|arpa)$/.test(host)) return '';
  return host;
}
