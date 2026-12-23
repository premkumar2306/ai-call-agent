import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import WhatsAppOnboarding from './WhatsAppOnboarding';

const events = ['confirmation', 'reminder', 'cancellation', 'missed_call', 'confirmation_calendar'];
const templates = { events: events.map(event => ({ event, family: event === 'reminder' ? 'my_own' : null, ready: false })), defaults: events.map(event => ({ event, family: `avery_${event}` })) };

function mockApi() {
  const calls: { method: string; url: string; body: any }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    calls.push({ method: init.method ?? 'GET', url: String(url), body: init.body ? JSON.parse(String(init.body)) : null });
    const data = String(url).endsWith('/health') ? { numbers: [] } : templates;
    return new Response(JSON.stringify({ success: true, data }), { status: 200 });
  }));
  return calls;
}

const status = { appSecret: false, verifyToken: false, accessToken: true, businessAccountId: true, webhookPath: '/whatsapp/webhook' };
const view = (s = status) => render(<WhatsAppOnboarding base="https://api.example" adminKey="k" status={s} mappedNumbers={0} onTemplatesChanged={() => {}} />);

describe('WhatsApp guided setup', () => {
  it('opens the first unfinished step and shows commands only for missing keys', async () => {
    mockApi();
    localStorage.clear();
    view();
    expect(screen.getByRole('button', { name: /1\. Verify your business/ })).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(screen.getByRole('button', { name: /3\. Add your keys/ }));
    expect(screen.getByText('npx wrangler secret put WA_APP_SECRET')).toBeInTheDocument();
    expect(screen.queryByText('npx wrangler secret put WA_ACCESS_TOKEN')).not.toBeInTheDocument();
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '0');
  });

  it('one click creates the messages and selects them without replacing a chosen one', async () => {
    const calls = mockApi();
    view();
    fireEvent.click(screen.getByRole('button', { name: /7\. Turn on automatic messages/ }));
    const create = screen.getByRole('button', { name: 'Create all messages' });
    await waitFor(() => expect(create).toBeEnabled());
    fireEvent.click(create);
    await waitFor(() => expect(screen.getByText(/Sent to Meta for review/)).toBeInTheDocument());
    expect(calls.filter(c => c.method === 'POST').map(c => c.body.event)).toEqual(events);
    expect(calls.filter(c => c.method === 'PUT').map(c => c.body.event)).toEqual(events.filter(e => e !== 'reminder'));
  });
});
