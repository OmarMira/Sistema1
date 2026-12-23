import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { IdentityMailTransport, IdentityMessage } from './mail';

interface RelayCredential {
  version: 1;
  installationId: string;
  expiresAt: string;
  relayUrl: string;
  token: string;
}
function credential(): RelayCredential & { root: string } {
  const root = process.env.ACCOUNTEXPRESS_DATA_DIR;
  if (!root || !path.isAbsolute(root) || root.split(/[\\/]/).includes('..')) throw new Error('configuration');
  let ancestor = path.resolve(root);
  for (;;) {
    if (fs.lstatSync(ancestor).isSymbolicLink()) throw new Error('configuration');
    const parent = path.dirname(ancestor); if (parent === ancestor) break; ancestor = parent;
  }
  const realRoot = fs.realpathSync.native(root);
  const file = path.join(realRoot, 'relay.json');
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096) throw new Error('configuration');
  const value = JSON.parse(fs.readFileSync(file, 'utf8')) as RelayCredential;
  if (!value || Object.keys(value).sort().join(',') !== 'expiresAt,installationId,relayUrl,token,version' || value.version !== 1 ||
    typeof value.installationId !== 'string' || !/^[A-Za-z0-9_-]{8,80}$/.test(value.installationId) ||
    typeof value.expiresAt !== 'string' || !Number.isFinite(Date.parse(value.expiresAt)) || Date.parse(value.expiresAt) <= Date.now() ||
    typeof value.token !== 'string' || value.token.length < 16 || value.token.length > 2048) throw new Error('configuration');
  const url = new URL(value.relayUrl);
  if (url.protocol !== 'https:' || url.hostname !== 'script.google.com' || url.port || url.username || url.password || url.hash || url.search || !/^\/macros\/s\/[A-Za-z0-9_-]{10,256}\/exec$/.test(url.pathname)) throw new Error('configuration');
  return { ...value, root: realRoot };
}
async function boundedJson(response: Response): Promise<unknown> {
  if (!response.body) throw new Error('response');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = []; let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read(); if (done) break;
      bytes += value.byteLength;
      if (bytes > 8192) { await reader.cancel(); throw new Error('response'); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}
// A non-secret empty local marker allows retry on a later successful login.
// A receipt is tied to the issued ID; changing a token for the same ID does not recount.
function marker(file: string): boolean {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== 0) throw new Error('configuration');
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}
export async function reportInstalledActivation(begin: boolean): Promise<void> {
  if (process.env.ACCOUNTEXPRESS_MAIL_MODE !== 'relay') return;
  try {
    const cfg = credential();
    const pending = path.join(cfg.root, 'relay-activation-' + cfg.installationId + '.pending');
    const confirmed = path.join(cfg.root, 'relay-activation-' + cfg.installationId + '.confirmed');
    if (marker(confirmed)) return;
    if (!marker(pending)) {
      if (!begin) return;
      try { fs.writeFileSync(pending, '', { flag: 'wx', mode: 0o600 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || !marker(pending)) throw error; }
    }
    await deliverRelay({ type: 'activation' }, 3000, cfg);
    // The remote operation is deduplicated, including concurrent retries. A crash
    // before this rename leaves a pending marker and cannot create another count.
    if (!marker(confirmed) && marker(pending)) fs.renameSync(pending, confirmed);
  } catch { /* Never make authentication depend on telemetry availability. */ }
}
async function deliverRelay(message: IdentityMessage | { type: 'activation' }, timeoutMs: number, issuedConfig?: RelayCredential): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const config = issuedConfig ?? credential();
      const controller = new AbortController();
      timer = setTimeout(() => controller.abort(), timeoutMs);
      let url = config.relayUrl;
      const body = JSON.stringify({ version: 1, token: config.token, requestId: randomUUID(), language: process.env.ACCOUNTEXPRESS_LANGUAGE === 'en' ? 'en' : 'es', message });
      for (let hop = 0; hop <= 2; hop++) {
        const response = await fetch(url, { method: hop === 0 ? 'POST' : 'GET', ...(hop === 0 ? { headers: { 'Content-Type': 'application/json' }, body } : {}), redirect: 'manual', signal: controller.signal });
        if (response.status === 200) {
          const result = await boundedJson(response) as { ok?: boolean; code?: string };
          if (result?.ok === true && result.code === 'accepted') return;
          throw new Error('rejected');
        }
        if (![302, 303].includes(response.status) || hop === 2) throw new Error('redirect');
        const location = response.headers.get('location');
        if (!location) throw new Error('redirect');
        const target = new URL(location, url);
        if (target.protocol !== 'https:' || target.hostname !== 'script.googleusercontent.com' || target.username || target.password || target.port || target.hash || target.pathname !== '/macros/echo') throw new Error('redirect');
        await response.body?.cancel();
        url = target.href;
      }
      throw new Error('response');
    } catch {
      // One sanitized failure; never log credentials, codes, recipients or provider errors.
      throw new Error('Relay delivery unavailable');
    } finally { if (timer !== undefined) clearTimeout(timer); }
}
export class RelayTransport implements IdentityMailTransport {
  async send(message: IdentityMessage): Promise<void> { return deliverRelay(message, 10000); }
  async recordActivation(): Promise<void> { return deliverRelay({ type: 'activation' }, 3000); }
}
