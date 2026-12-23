import { useEffect, useState } from 'react';
import { api } from '../auth';
import { Button, Card, EmptyState, Status, Table } from '../components/ui';
import WhatsAppOnboarding from '../components/WhatsAppOnboarding';
import WhatsAppHealth from '../components/WhatsAppHealth';
import WhatsAppTemplates from '../components/WhatsAppTemplates';

// Operator → WhatsApp: the guided setup (GET /admin/whatsapp-status, booleans
// only), which business answers each number (/admin/whatsapp-numbers),
// number health and message templates.

interface Props { base: string; adminKey: string; sectors: { key: string; name: string }[] }
interface WaStatus { appSecret: boolean; verifyToken: boolean; accessToken: boolean; businessAccountId?: boolean; webhookPath: string }
interface WaRow { phoneNumberId: string; businessType: string; label: string | null }

export default function WhatsAppSetup({ base, adminKey, sectors }: Props) {
  const auth = { 'X-Admin-Key': adminKey };
  const [status, setStatus] = useState<WaStatus | null>(null);
  const [rows, setRows] = useState<WaRow[] | null>(null);
  const [id, setId] = useState('');
  const [business, setBusiness] = useState('');
  const [label, setLabel] = useState('');
  const [busy, setBusy] = useState(false);
  const [version, setVersion] = useState(0);
  const [msg, setMsg] = useState<{ text: string; ok: boolean } | null>(null);
  const nameOf = (key: string) => sectors.find(s => s.key === key)?.name ?? key;

  const load = () => api<WaRow[]>(base, '/admin/whatsapp-numbers', auth).then(setRows).catch(e => setMsg({ text: e.message, ok: false }));
  useEffect(() => {
    api<WaStatus>(base, '/admin/whatsapp-status', auth).then(setStatus).catch(e => setMsg({ text: e.message, ok: false }));
    load();
  }, [base, adminKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const run = async (fn: () => Promise<unknown>, ok: string) => {
    setBusy(true); setMsg(null);
    try { await fn(); setMsg({ text: ok, ok: true }); await load(); }
    catch (e: any) { setMsg({ text: e.message, ok: false }); }
    finally { setBusy(false); }
  };

  return (
    <>
      {!status ? <Card title="Set up WhatsApp"><p className="muted" role="status">Checking…</p></Card> : (
        <WhatsAppOnboarding base={base} adminKey={adminKey} status={status} mappedNumbers={rows?.length ?? 0} onTemplatesChanged={() => setVersion(v => v + 1)} />
      )}

      <div id="wa-numbers" className="stack">
      <Card title="Numbers and businesses" description="Which business answers each WhatsApp number. Changes apply to the next message; no redeploy needed.">
        {rows && rows.length === 0 && (
          <EmptyState title="No WhatsApp numbers mapped yet">
            Find the phone number ID in Meta's WhatsApp Manager (API Setup), then add it below with the business that should answer.
          </EmptyState>
        )}
        {rows && rows.length > 0 && (
          <Table head={['Phone number ID', 'Business', 'Label', <span className="sr-only">Actions</span>]}>
            {rows.map(r => (
              <tr key={r.phoneNumberId}>
                <td className="mono" data-label="Number ID">{r.phoneNumberId}</td>
                <td data-label="Business">{nameOf(r.businessType)}</td>
                <td className="dim" data-label="Label">{r.label ?? ''}</td>
                <td className="num">
                  <Button variant="danger" size="sm" disabled={busy} onClick={() => confirm(`Stop routing ${r.phoneNumberId}?`) &&
                    run(() => api(base, `/admin/whatsapp-numbers/${r.phoneNumberId}`, auth, { method: 'DELETE' }), `${r.phoneNumberId} removed.`)}>Remove</Button>
                </td>
              </tr>
            ))}
          </Table>
        )}
        <form className="form-row" onSubmit={e => {
          e.preventDefault();
          run(() => api(base, '/admin/whatsapp-numbers', auth, { method: 'PUT', body: { phoneNumberId: id, businessType: business, label: label || undefined } })
            .then(() => { setId(''); setLabel(''); }), `That number is now answered by ${nameOf(business)}.`);
        }}>
          <div className="field grow">
            <label htmlFor="wa-id">Phone number ID</label>
            <input id="wa-id" className="input" inputMode="numeric" placeholder="e.g. 1234567890" value={id} onChange={e => setId(e.target.value.trim())} />
          </div>
          <div className="field grow">
            <label htmlFor="wa-biz">Business</label>
            <select id="wa-biz" className="input" value={business} onChange={e => setBusiness(e.target.value)}>
              <option value="">Choose…</option>
              {sectors.map(s => <option key={s.key} value={s.key}>{s.name}</option>)}
            </select>
          </div>
          <div className="field grow">
            <label htmlFor="wa-label">Label (optional)</label>
            <input id="wa-label" className="input" placeholder="e.g. Main line" value={label} onChange={e => setLabel(e.target.value)} />
          </div>
          <Button type="submit" busy={busy} disabled={!id || !business}>Add</Button>
        </form>
        <Status msg={msg} />
      </Card>
      </div>

      <WhatsAppHealth base={base} adminKey={adminKey} sectors={sectors} />
      <WhatsAppTemplates key={version} base={base} adminKey={adminKey} />
    </>
  );
}
