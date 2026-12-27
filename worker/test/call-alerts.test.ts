import { afterEach, describe, expect, it, vi } from 'vitest';
import { alertCallFailure } from '../src/services/call-alerts';
import type { Env } from '../src/types';

const failure = { reason: 'llm' as const, businessType: 'jas_dental', callId: 'abcd1234', outcome: 'an apology, then a transfer to staff.' };

function env(limited: boolean, extra: Partial<Env> = {}): Env {
  return {
    ADMIN_NOTIFY_EMAIL: 'ops@example.com', RESEND_API_KEY: 're_test',
    RATE_LIMITER: { idFromName: (k: string) => k, get: () => ({ fetch: async () => Response.json({ limited }) }) },
    ...extra,
  } as unknown as Env;
}

afterEach(() => vi.unstubAllGlobals());

describe('alertCallFailure', () => {
  it('emails the operator what failed and what the caller got', async () => {
    const send = vi.fn(async (_url: string, _init: RequestInit) => Response.json({}));
    vi.stubGlobal('fetch', send);
    await alertCallFailure(env(false), failure);
    const body = JSON.parse(String(send.mock.calls[0]![1].body));
    expect(body.to).toEqual(['ops@example.com']);
    expect(body.subject).toBe('Avery call problem: the AI model failed');
    expect(body.text).toContain('jas_dental');
    expect(body.text).toContain('transfer to staff');
  });

  it('sends nothing inside the hour, or when no address is set', async () => {
    const send = vi.fn();
    vi.stubGlobal('fetch', send);
    await alertCallFailure(env(true), failure);
    await alertCallFailure(env(false, { ADMIN_NOTIFY_EMAIL: undefined }), failure);
    expect(send).not.toHaveBeenCalled();
  });

  it('never throws into the call when the email service is down', async () => {
    vi.stubGlobal('fetch', async () => new Response('down', { status: 500 }));
    await expect(alertCallFailure(env(false), failure)).resolves.toBeUndefined();
  });
});
