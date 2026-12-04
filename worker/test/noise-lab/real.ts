// --real mode: the lab's mixed audio goes to the real Deepgram (and optionally Sarvam) streaming
// STT instead of the emulator. Run by the owner on their own machine; keys come from the repo-root
// .env or worker/.dev.vars and are only ever put in a request header. Nothing is saved but numbers.

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const WORKER = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

export interface Keys { deepgram?: string; sarvam?: string }

/** KEY=VALUE lines (optional quotes, # comments). Values are never printed. */
function parseEnv(file: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(file)) return out;
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    let v = m[2]!.trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    else v = v.replace(/\s+#.*$/, '');
    out[m[1]!] = v;
  }
  return out;
}

export function loadKeys(): Keys {
  const env = { ...parseEnv(join(WORKER, '..', '.env')), ...parseEnv(join(WORKER, '.dev.vars')) };
  return { deepgram: process.env.DEEPGRAM_API_KEY || env.DEEPGRAM_API_KEY || undefined, sarvam: process.env.SARVAM_API_KEY || env.SARVAM_API_KEY || undefined };
}

/** Fails with a clear message naming the missing key (never its value). */
export function requireKeys(keys: Keys, need: ('deepgram' | 'sarvam')[]): void {
  const missing = need.filter(k => !keys[k]).map(k => (k === 'deepgram' ? 'DEEPGRAM_API_KEY' : 'SARVAM_API_KEY'));
  if (missing.length) throw new Error(`noise:lab --real needs ${missing.join(' and ')} in the repo-root .env or worker/.dev.vars (or the environment).`);
}

/** What the adapters expect from `(await fetch(url)).webSocket` in Workers: accept, addEventListener, send, close. */
class RealSocket {
  private listeners: Record<string, ((e: any) => void)[]> = {};
  constructor(private ws: WebSocket) {
    ws.on('message', (data, isBinary) => this.fire('message', { data: isBinary ? data : data.toString() }));
    ws.on('close', (code, reason) => this.fire('close', { code, reason: reason.toString() }));
    ws.on('error', (e) => this.fire('error', { message: e.message }));
  }
  private fire(type: string, e: unknown) { for (const fn of this.listeners[type] ?? []) fn(e); }
  accept() {}
  addEventListener(type: string, fn: (e: any) => void) { (this.listeners[type] ??= []).push(fn); }
  send(d: unknown) { if (this.ws.readyState === WebSocket.OPEN) this.ws.send(d as Buffer); }
  close() { try { this.ws.close(); } catch { /* already closed */ } }
}

/** A fetch() the STT adapters can use: opens the real provider socket with the real key in its header. */
export function realFetch(keys: Keys): typeof fetch {
  return (async (input: string) => {
    const url = new URL(String(input));
    let headers: Record<string, string>;
    if (url.hostname === 'api.deepgram.com') { requireKeys(keys, ['deepgram']); headers = { Authorization: `Token ${keys.deepgram}` }; }
    else if (url.hostname === 'api.sarvam.ai') { requireKeys(keys, ['sarvam']); headers = { 'Api-Subscription-Key': keys.sarvam! }; }
    else throw new Error(`noise:lab --real: unexpected host ${url.hostname}`);
    url.protocol = 'wss:';
    const ws = new WebSocket(url.toString(), { headers });
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      // The provider's status only: a rejected key must not echo anything sensitive.
      ws.once('unexpected-response', (_req, res) => reject(new Error(`${url.hostname} refused the stream (HTTP ${res.statusCode})`)));
      ws.once('error', (e) => reject(new Error(`${url.hostname}: ${e.message.replace(/Token\s+\S+/g, 'Token ***')}`)));
    });
    return { status: 101, webSocket: new RealSocket(ws) };
  }) as unknown as typeof fetch;
}
