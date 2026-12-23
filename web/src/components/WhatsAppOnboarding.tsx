import { useEffect, useState, type ReactNode } from 'react';
import { api } from '../auth';
import { Badge, Button, Card, Status } from './ui';

// Operator → WhatsApp → guided setup: one step open at a time, ticked from
// what the Worker can see (which settings exist, mapped numbers, a delivered
// message, template approvals). Meta's own screens can't be checked from
// here, so those two steps are ticked by hand, per browser.

interface Status_ { appSecret: boolean; verifyToken: boolean; accessToken: boolean; businessAccountId?: boolean; webhookPath: string }
interface Props { base: string; adminKey: string; status: Status_; mappedNumbers: number; onTemplatesChanged: () => void }
interface Templates { events: { event: string; family: string | null; ready: boolean }[]; defaults: { event: string; family: string }[] }

/** The messages most businesses need; the rest are on the templates card. */
const CORE = ['confirmation', 'reminder', 'cancellation', 'missed_call', 'confirmation_calendar'];
const GUIDE = 'https://github.com/premkumar2306/ai-call-agent/blob/main/docs/whatsapp-setup.md';
const HAND_KEY = 'avery.wa.setup';

const loadHand = (): Record<string, boolean> => { try { return JSON.parse(localStorage.getItem(HAND_KEY) ?? '{}') ?? {}; } catch { return {}; } };

function Copy({ text, label }: { text: string; label: string }) {
  const [done, setDone] = useState(false);
  return (
    <div className="copy-row">
      <code>{text}</code>
      <Button variant="secondary" size="sm" aria-label={`Copy ${label}`}
        onClick={() => navigator.clipboard?.writeText(text).then(() => setDone(true), () => setDone(false))}>{done ? 'Copied' : 'Copy'}</Button>
    </div>
  );
}

const Out = ({ href, children }: { href: string; children: ReactNode }) => <a href={href} target="_blank" rel="noreferrer">{children} ↗</a>;

export default function WhatsAppOnboarding({ base, adminKey, status, mappedNumbers, onTemplatesChanged }: Props) {
  const auth = { 'X-Admin-Key': adminKey };
  const [templates, setTemplates] = useState<Templates | null>(null);
  const [messaged, setMessaged] = useState(false);
  const [hand, setHand] = useState(loadHand);
  const [open, setOpen] = useState<string | null>(null);
  const [verifyToken] = useState(() => Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join(''));
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ text: string; ok: boolean } | null>(null);

  const load = async () => {
    const [t, h] = await Promise.all([
      api<Templates>(base, '/admin/whatsapp/templates', auth),
      api<{ numbers: { lastMessageAt: number | null }[] }>(base, '/admin/whatsapp/health', auth),
    ]);
    setTemplates(t);
    setMessaged(!!h.numbers?.some(n => n.lastMessageAt));
  };
  const fail = (e: any) => setMsg({ text: e.message, ok: false });
  useEffect(() => { load().catch(fail); }, [base, adminKey, mappedNumbers]); // eslint-disable-line react-hooks/exhaustive-deps

  const tick = (key: string, on: boolean) => {
    const next = { ...hand, [key]: on };
    setHand(next);
    try { localStorage.setItem(HAND_KEY, JSON.stringify(next)); } catch { /* private window */ }
  };

  const run = async (fn: () => Promise<void>, ok: string) => {
    setBusy(true); setMsg(null);
    try { await fn(); setMsg({ text: ok, ok: true }); }
    catch (e) { fail(e); }
    finally { await load().catch(fail); onTemplatesChanged(); setBusy(false); }
  };

  const createMessages = () => run(async () => {
    for (const e of templates?.events.filter(x => CORE.includes(x.event)) ?? []) {
      const family = templates!.defaults.find(d => d.event === e.event)?.family;
      if (!family) continue;
      await api(base, '/admin/whatsapp/templates', auth, { body: { event: e.event } });
      if (!e.family) await api(base, '/admin/whatsapp/templates/choice', auth, { method: 'PUT', body: { event: e.event, family } });
    }
  }, 'Sent to Meta for review. Approval usually takes minutes, sometimes a day.');

  const core = templates?.events.filter(e => CORE.includes(e.event)) ?? [];
  const approved = core.filter(e => e.ready).length;
  const keys = [
    { set: status.verifyToken, name: 'WA_VERIFY_TOKEN', what: 'a password you make up. Use the one below.' },
    { set: status.appSecret, name: 'WA_APP_SECRET', what: 'Meta app → App settings → Basic → App secret.' },
    { set: status.accessToken, name: 'WA_ACCESS_TOKEN', what: 'Business settings → System users → Generate token, expiry “Never”.' },
    { set: !!status.businessAccountId, name: 'WA_BUSINESS_ACCOUNT_ID', what: 'WhatsApp Manager → Account tools.' },
  ];
  const keysDone = keys.every(k => k.set);
  const webhook = `${base}${status.webhookPath}`;

  const handTick = (key: string, label: string) => (
    <label className="switch-row">
      <input type="checkbox" checked={!!hand[key]} onChange={e => tick(key, e.target.checked)} />
      <span className="what">{label}</span>
    </label>
  );

  const steps: { key: string; title: string; time: string; done: boolean; body: ReactNode }[] = [
    {
      key: 'business', title: 'Verify your business with Meta', time: '10 min, then 1–5 days’ wait', done: !!hand.business,
      body: <>
        <p>Open <Out href="https://business.facebook.com/settings">Meta Business settings</Out> → Business info → Start verification. Have your GST, Udyam or Shop and Establishment certificate ready. You can carry on with the next steps while you wait.</p>
        {handTick('business', 'I’ve submitted the documents')}
      </>,
    },
    {
      key: 'app', title: 'Create the Meta app and add your number', time: '15 min', done: !!hand.app || keysDone,
      body: <>
        <ol>
          <li>Open <Out href="https://developers.facebook.com/apps">Meta for Developers</Out> → Create app → Business → add <strong>WhatsApp</strong>.</li>
          <li>In <Out href="https://business.facebook.com/wa/manage/phone-numbers/">WhatsApp Manager</Out>, add your phone number and enter the code Meta sends. It must not already be on the WhatsApp app.</li>
        </ol>
        {handTick('app', 'My number is added')}
      </>,
    },
    {
      key: 'keys', title: 'Add your keys', time: '5 min', done: keysDone,
      body: <>
        <p>Run each command in the <code>worker</code> folder and paste the value when asked. Never paste a key into this page, a chat or an email.</p>
        <ul className="plain-list">
          {keys.map(k => (
            <li key={k.name}>
              <div className="row-between"><span className="small">{k.what}</span>{k.set ? <Badge tone="success">Set</Badge> : <Badge tone="warning">Missing</Badge>}</div>
              {!k.set && <Copy text={`npx wrangler secret put ${k.name}`} label={k.name} />}
            </li>
          ))}
        </ul>
        {!status.verifyToken && <><p className="small">A new verify token for you (keep it for the next step):</p><Copy text={verifyToken} label="verify token" /></>}
      </>,
    },
    {
      key: 'webhook', title: 'Connect Meta to Avery', time: '5 min', done: messaged,
      body: <>
        <p>In your Meta app → WhatsApp → Configuration → Webhook, paste this Callback URL with your verify token, then subscribe to <code>messages</code>, <code>message_template_status_update</code> and <code>phone_number_quality_update</code>.</p>
        <Copy text={webhook} label="callback URL" />
        <p>Then link the app to your WhatsApp account:</p>
        <Copy text="npm run whatsapp-setup" label="setup command" />
      </>,
    },
    {
      key: 'map', title: 'Choose which business answers', time: '1 min', done: mappedNumbers > 0,
      body: <>
        <p>Add the number’s <strong>phone number ID</strong> (Meta app → WhatsApp → API Setup) and pick the business.</p>
        <Button size="sm" onClick={() => document.getElementById('wa-numbers')?.scrollIntoView({ behavior: 'smooth' })}>Add the number</Button>
      </>,
    },
    {
      key: 'test', title: 'Send a test message', time: '1 min', done: messaged,
      body: <>
        <p>From your own phone, send “Hi” to the business number. You should get a reply in a few seconds.</p>
        <Button size="sm" variant="secondary" busy={busy} onClick={() => run(async () => {}, 'Checked.')}>I’ve sent it, check</Button>
      </>,
    },
    {
      key: 'messages', title: 'Turn on automatic messages', time: '1 click, then Meta’s approval', done: core.length > 0 && approved === core.length,
      body: <>
        <p>Meta must approve any message your business sends first. One click sends Avery’s confirmation, reminder, cancellation, missed-call and calendar-link messages for approval and selects them. Each is used only once approved, and owners still switch reminders, follow-ups and calendar links on themselves.</p>
        <p className="small muted">{approved} of {core.length || CORE.length} approved.{!status.businessAccountId && ' Add WA_BUSINESS_ACCOUNT_ID first.'}</p>
        <div className="form-row">
          <Button busy={busy} disabled={!status.businessAccountId || !status.accessToken || !templates} onClick={createMessages}>Create all messages</Button>
          <Button variant="secondary" disabled={busy || !status.businessAccountId}
            onClick={() => run(async () => { await api(base, '/admin/whatsapp/templates/sync', auth, { method: 'POST' }); }, 'Statuses updated from Meta.')}>Check approval</Button>
        </div>
      </>,
    },
  ];

  const doneCount = steps.filter(s => s.done).length;
  const current = open ?? steps.find(s => !s.done)?.key ?? '';

  return (
    <Card title="Set up WhatsApp" description="Seven steps, about 40 minutes of your time. Meta’s checks can add a few days.">
      <div className="setup-line">
        <span className="small strong">{doneCount} of {steps.length} done</span>
        <div className="progress" role="progressbar" aria-label="Setup progress" aria-valuemin={0} aria-valuemax={steps.length} aria-valuenow={doneCount}>
          <div style={{ width: `${(doneCount / steps.length) * 100}%` }} />
        </div>
      </div>
      <ol className="wizard">
        {steps.map((s, i) => (
          <li key={s.key}>
            <button type="button" className="wizard-head" aria-expanded={current === s.key} onClick={() => setOpen(current === s.key ? '' : s.key)}>
              <span className={`check${s.done ? ' done' : ''}`} aria-hidden="true">✓</span>
              <span className="what"><span className="strong">{i + 1}. {s.title}</span><span className="muted small">{s.done ? 'Done' : s.time}</span></span>
              <span aria-hidden="true">{current === s.key ? '▾' : '▸'}</span>
            </button>
            {current === s.key && <div className="wizard-body">{s.body}</div>}
          </li>
        ))}
      </ol>
      <p className="small muted">Stuck? <Out href={GUIDE}>Full guide with troubleshooting</Out></p>
      <Status msg={msg} />
    </Card>
  );
}
