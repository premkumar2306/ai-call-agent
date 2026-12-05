import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Product, SectorMeta, SessionPayload } from '../src/types';

// runTurn's speculative gate (sectors.speculative_start): a turn started during the end-of-turn hold must not run a
// tool or touch history until the hold releases with the same words.
type Step = { text?: string; tool?: { name: string; input: Record<string, unknown> } };
let script: Step[] = [];
let requests: any[] = [];

vi.mock('../src/config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/config')>()),
  createAnthropic: () => ({
    messages: {
      stream(body: any) {
        requests.push(structuredClone(body));
        const step = script.shift();
        if (!step) throw new Error('model called more times than scripted');
        const content: any[] = [];
        if (step.text) content.push({ type: 'text', text: step.text });
        if (step.tool) content.push({ type: 'tool_use', id: `tu_${requests.length}`, name: step.tool.name, input: step.tool.input });
        return {
          async *[Symbol.asyncIterator]() { if (step.text) yield { type: 'content_block_delta', delta: { type: 'text_delta', text: step.text } }; },
          async finalMessage() { return { content, stop_reason: step.tool ? 'tool_use' : 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }; },
        };
      },
    },
  }),
}));

const { runTurn } = await import('../src/services/turn.service');
const { createCallCache } = await import('../src/services/call-context');

const META: SectorMeta = { name: 'Smile Dental', model: 'service', categories: ['DENTAL'], hours: { mon: '9am–5pm' }, timezone: 'Asia/Kolkata', currency: 'INR', locale: 'en-IN', countryCode: 'IN', vertical: 'clinic', kind: 'dental' };
const PRODUCTS = [{
  id: 'cleaning', businessType: 'smile', vendorId: 'v', vendorName: 'Smile', name: 'Teeth Cleaning', category: 'DENTAL', type: 'SERVICE_APPOINTMENT',
  fulfillmentType: 'SERVICE_BOOKING', description: '', priceCents: 50000, originalPriceCents: 50000, isActive: true, durationMinutes: 30,
}] as Product[];
const SESSION: SessionPayload = { sub: 'caller-1', businessType: 'smile', iat: 0, exp: 0, account: { tier: 'BASIC', store_credit_cents: 0 } };

const kv = () => { const m = new Map<string, string>(); return { get: async (k: string) => m.get(k) ?? null, put: async (k: string, v: string) => { m.set(k, v); }, delete: async (k: string) => { m.delete(k); } }; };
const env = () => ({ CART: kv(), CACHE: kv(), DB: { prepare: () => ({ bind: () => ({ run: async () => {} }) }) } }) as any;
const cacheFor = () => { const c = createCallCache(); Object.assign(c, { sectorMeta: META, productsAll: PRODUCTS, orders: [], ordersLoaded: true, bookedDatetimes: new Map(), calendarBusy: [] }); return c; };
const deferred = () => { let resolve!: (ok: boolean) => void; const p = new Promise<boolean>(r => { resolve = r; }); return { p, resolve }; };
const tick = () => new Promise(r => setTimeout(r, 0));

beforeEach(() => { script = []; requests = []; });

describe('runTurn with a speculative gate', () => {
  it('adopted: the reply streams ahead, then commits once the gate opens', async () => {
    const cache = cacheFor();
    script = [{ text: 'We open at nine.' }];
    const g = deferred();
    const chunks: string[] = [];
    let done = false;
    const run = runTurn(env(), SESSION, 'CA1', 'when do you open', { cache, gate: g.p, onChunk: c => { chunks.push(c); } }).then(r => { done = true; return r; });
    await tick(); await tick();
    expect(chunks).toEqual(['We open at nine.']);   // generated ahead of the hold
    expect(done).toBe(false);
    expect(cache.history).toHaveLength(0);          // nothing recorded yet
    g.resolve(true);
    const res = await run;
    expect(res.committed).toBe(true);
    expect(cache.history.map(t => t.role)).toEqual(['user', 'assistant']);
  });

  it('adopted: a tool runs only after the gate opens', async () => {
    const cache = cacheFor();
    script = [{ tool: { name: 'check_availability', input: { service_id: 'cleaning' } } }, { text: 'Here are some times.' }];
    const g = deferred();
    const run = runTurn(env(), SESSION, 'CA2', 'book me in', { cache, gate: g.p });
    await tick(); await tick();
    expect(requests).toHaveLength(1);               // first round only; the tool is waiting
    expect(cache.messages).toHaveLength(0);
    g.resolve(true);
    const res = await run;
    expect(res.committed).toBe(true);
    expect(JSON.stringify(cache.messages)).toContain('tool_result');   // the tool ran
  });

  it('void: no tool, no history, uncommitted', async () => {
    const cache = cacheFor();
    script = [{ tool: { name: 'check_availability', input: { service_id: 'cleaning' } } }, { text: 'never asked for' }];
    const g = deferred();
    const run = runTurn(env(), SESSION, 'CA3', 'book me in', { cache, gate: g.p });
    await tick(); await tick();
    g.resolve(false);
    const res = await run;
    expect(requests).toHaveLength(1);
    expect(res.committed).toBe(false);
    expect(cache.history).toHaveLength(0);
    expect(cache.messages).toHaveLength(0);
  });

  it('void after the reply finished: still nothing recorded', async () => {
    const cache = cacheFor();
    script = [{ text: 'We open at nine.' }];
    const g = deferred();
    const run = runTurn(env(), SESSION, 'CA4', 'when do you open', { cache, gate: g.p });
    await tick(); await tick();
    g.resolve(false);
    const res = await run;
    expect(res.committed).toBe(false);
    expect(cache.history).toHaveLength(0);
  });

  it('no gate (flag off): runs and commits exactly as before', async () => {
    const cache = cacheFor();
    script = [{ text: 'We open at nine.' }];
    const res = await runTurn(env(), SESSION, 'CA5', 'when do you open', { cache });
    expect(res.committed).toBe(true);
    expect(cache.history.map(t => t.role)).toEqual(['user', 'assistant']);
  });
});
