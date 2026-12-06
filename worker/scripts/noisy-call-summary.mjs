// Summarises call_turn_metrics rows from scripts/noisy-call-test.sh: numbers only, never words.
// Usage: node scripts/noisy-call-summary.mjs turns.json   (wrangler d1 execute --json output)
import { readFileSync } from 'node:fs';

const raw = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const rows = (Array.isArray(raw) ? raw[0] : raw).results;
const pct = (xs, q) => { if (!xs.length) return '-'; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(q * s.length))]; };
const groups = new Map();
for (const r of rows) {
  const [, , mode, ...name] = r.call_sid.split('-');
  const k = `${mode} | ${name.join('-')}`;
  if (!groups.has(k)) groups.set(k, []);
  groups.get(k).push({ ...r, b: JSON.parse(r.barge || '{}') });
}
console.log('| mode | call | turns | cut-offs | withdrawn | pauses / resumes / confirms | yield ms | clear ms | SNR dB p50 | first audio p50 ms |');
console.log('|---|---|---|---|---|---|---|---|---|---|');
for (const [k, ts] of [...groups].sort()) {
  const e = ts.map(t => t.b.engine).filter(Boolean);
  const sum = f => e.reduce((n, x) => n + (x[f] ?? 0), 0);
  const cut = ts.filter(t => t.b.interrupts);
  const reasons = [...new Set(cut.map(t => t.b.reason))].join(',');
  const yields = e.map(x => x.yieldMs).filter(x => x !== undefined);
  const clears = cut.map(t => t.b.clearMs).filter(x => x !== undefined);
  const snr = e.map(x => x.snrDb).filter(x => x !== undefined);
  const first = ts.filter(t => t.t_first_sent).map(t => t.t_first_sent - t.t_speech_end);
  console.log(`| ${k} | ${ts.length} | ${cut.length}${reasons ? ` (${reasons})` : ''} | ${ts.filter(t => t.b.withdrawn).length} | ${e.length ? `${sum('pauses')} / ${sum('resumes')} / ${sum('confirms')}` : '-'} | ${yields.join(' ') || '-'} | ${clears.join(' ') || '-'} | ${pct(snr, 0.5)} | ${pct(first, 0.5)} |`);
}
