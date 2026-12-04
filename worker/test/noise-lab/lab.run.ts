// npm run noise:lab            fast subset (CI): hospital babble at 5 dB plus spot checks
// NOISE_LAB_FULL=1 npm run noise:lab   every bed × SNR 20/10/5/0, more trials
// NOISE_LAB_POLICIES=today-us,today-in   choose policies; NOISE_LAB_EMU=0.5,1,2 spurious-word sensitivity
//
// Writes test/noise-lab/report/noise-lab.{md,json} and prints the target table.

import { it, vi } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rng } from './dsp';
import { BED_NAMES, makeBed, type BedName } from './noise';
import { hasEspeak } from './speech';
import { Sim, type Policy, type Script } from './sim';
import { SCENARIOS, buildScenario, score, type Lang, type Outcome, type ScenarioName } from './scenarios';
import { baselinePolicy } from './baseline';
import { protoPolicy } from './proto';

const FULL = process.env.NOISE_LAB_FULL === '1';
const OUT = join(dirname(fileURLToPath(import.meta.url)), 'report');

interface PolicySpec { id: string; lang: Lang; stt: 'deepgram' | 'sarvam'; make: () => Policy }
export const POLICIES: PolicySpec[] = [
  { id: 'today-us', lang: 'en', stt: 'deepgram', make: () => baselinePolicy({ stt: 'deepgram', level: 'normal', endpointing: 'normal', lang: 'en' }) },
  { id: 'today-in', lang: 'en-in', stt: 'deepgram', make: () => baselinePolicy({ stt: 'deepgram', level: 'low', endpointing: 'patient', lang: 'en' }) },
  { id: 'proto', lang: 'en-in', stt: 'deepgram', make: () => protoPolicy({ lang: 'en', ...JSON.parse(process.env.NOISE_LAB_PROTO ?? '{}') }) },
  { id: 'today-sarvam', lang: 'hi', stt: 'sarvam', make: () => baselinePolicy({ stt: 'sarvam', level: 'low', endpointing: 'patient', lang: 'hi-en' }) },
];

interface Condition { bed: BedName; snr: number; trials: number; target?: boolean }
const CONDITIONS: Condition[] = FULL
  ? [{ bed: 'hospital', snr: 5, trials: 40, target: true },
     ...BED_NAMES.flatMap(bed => [20, 10, 5, 0].map(snr => ({ bed, snr, trials: 4 })))]
  : (process.env.NOISE_LAB_CONDITIONS ? JSON.parse(process.env.NOISE_LAB_CONDITIONS) : [{ bed: 'hospital', snr: 5, trials: 12, target: true }, { bed: 'hospital', snr: 20, trials: 3 }, { bed: 'tv', snr: 10, trials: 3 }, { bed: 'clatter', snr: 5, trials: 3 }]);
const EMU_SCALES = (process.env.NOISE_LAB_EMU ?? '1').split(',').map(Number);
const BED_SECONDS = 90;

async function runOne(p: PolicySpec, c: Condition, scenario: ScenarioName, trial: number, spuriousScale: number): Promise<Outcome> {
  const seed = 1000 * trial + SCENARIOS.indexOf(scenario) * 17 + c.snr;
  const r = rng(seed);
  const pick = <T>(xs: T[]) => xs[Math.floor(r() * xs.length)]!;
  const script = buildScenario(scenario, p.lang, pick, r) as Script & { pauseB?: string };
  const bed = makeBed(c.bed, BED_SECONDS, 1 + (trial % 2));
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] });
  vi.setSystemTime(1_700_000_000_000);
  try {
    const sim = new Sim(script, {
      bed, bedOffset: r() * (BED_SECONDS - script.seconds - 1), snrDb: c.snr, erlDb: 20 + r() * 10,
      stt: p.stt, seed, emu: { spuriousScale, echoScale: spuriousScale },
    }, p.make());
    if (script.pauseB) {
      const a = sim.utts[0]!;
      sim.schedule({ text: script.pauseB, voice: script.caller[0]!.voice, at: a.end + 1.2, label: 'directed' });
    }
    const ev = await sim.run();
    return score(scenario, sim, ev, script);
  } finally {
    vi.useRealTimers();
  }
}

const pct = (xs: number[], p: number) => { if (!xs.length) return undefined; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };
const rate = (n: number, d: number) => (d ? Math.round(1000 * n / d) / 10 : undefined);

export interface Row {
  policy: string; bed: string; snr: number; scenario: string; emu: number; n: number;
  passPct?: number; falseIntPct?: number; yieldP50?: number; yieldP90?: number; yield300Pct?: number;
  replyP50?: number; replyP90?: number; jumpInPct?: number; completedPct?: number; overlap500Pct?: number; phantom: number; pausesPerTurn?: number;
}

function aggregate(policy: string, c: Condition, scenario: string, emu: number, os: Outcome[]): Row {
  const yields = os.map(o => o.yieldMs).filter((x): x is number => x !== undefined);
  const replies = os.map(o => o.replyMs).filter((x): x is number => x !== undefined);
  const turns = os.reduce((s, o) => s + o.agentTurns, 0);
  return {
    policy, bed: c.bed, snr: c.snr, scenario, emu, n: os.length,
    passPct: rate(os.filter(o => o.pass).length, os.length),
    falseIntPct: rate(os.reduce((s, o) => s + o.falseInterrupts, 0), turns),
    ...(scenario === 'interrupt' ? { yieldP50: pct(yields, 0.5), yieldP90: pct(yields, 0.9), yield300Pct: rate(yields.filter(y => y <= 300).length, os.length) } : {}),
    ...(scenario === 'question' ? { replyP50: pct(replies, 0.5), replyP90: pct(replies, 0.9) } : {}),
    ...(scenario === 'pause' ? { jumpInPct: rate(os.filter(o => o.jumpedIn).length, os.length) } : {}),
    ...(scenario === 'booking' ? { completedPct: rate(os.filter(o => o.completed).length, os.length) } : {}),
    overlap500Pct: rate(os.filter(o => o.maxOverlapMs > 500).length, os.length),
    phantom: os.reduce((s, o) => s + o.phantomReplies, 0),
    pausesPerTurn: rate(os.reduce((s, o) => s + o.pauses, 0), turns),
  };
}

/** The five targets, at hospital babble 5 dB. */
export function targets(rows: Row[], policy: string, emu = 1) {
  const at = (s: string) => rows.find(r => r.policy === policy && r.bed === 'hospital' && r.snr === 5 && r.scenario === s && r.emu === emu);
  const agentSpeaking = ['noise_only', 'backchannel', 'side_talk', 'booking'].map(at).filter(Boolean) as Row[];
  const fi = agentSpeaking.reduce((s, r) => s + (r.falseIntPct ?? 0) * r.n, 0) / Math.max(1, agentSpeaking.reduce((s, r) => s + r.n, 0));
  const overlap = rows.filter(r => r.policy === policy && r.bed === 'hospital' && r.snr === 5 && r.emu === emu);
  return {
    falseInterruptPct: Math.round(fi * 10) / 10,
    yield300Pct: at('interrupt')?.yield300Pct,
    yieldP50: at('interrupt')?.yieldP50,
    pauseNoReplyPct: at('pause') ? 100 - (at('pause')!.jumpInPct ?? 0) : undefined,
    bookingPct: at('booking')?.completedPct,
    overlap500Pct: Math.max(...overlap.map(r => r.overlap500Pct ?? 0)),
    replyP50: at('question')?.replyP50,
  };
}

it.skipIf(!hasEspeak())('noise lab', async () => {
  const want = process.env.NOISE_LAB_POLICIES?.split(',');
  const policies = POLICIES.filter(p => !want || want.includes(p.id));
  const rows: Row[] = [];
  const t0 = Date.now();
  for (const emu of EMU_SCALES) for (const p of policies) for (const c of CONDITIONS) for (const s of SCENARIOS) {
    if (!c.target && s === 'booking' && !FULL) continue;
    const os: Outcome[] = [];
    for (let k = 0; k < c.trials; k++) os.push(await runOne(p, c, s, k, emu));
    rows.push(aggregate(p.id, c, s, emu, os));
  }
  mkdirSync(OUT, { recursive: true });
  writeFileSync(join(OUT, 'noise-lab.json'), JSON.stringify(rows, null, 1));
  const lines = ['| policy | emu | false int. % (≤2) | yield ≤300 ms % (≥95) | yield p50 ms | no reply in pause % (≥90) | booking % (≥95) | overlap>500 ms % (0) | question reply p50 ms |', '|---|---|---|---|---|---|---|---|---|'];
  for (const emu of EMU_SCALES) for (const p of policies) {
    const t = targets(rows, p.id, emu);
    lines.push(`| ${p.id} | ${emu} | ${t.falseInterruptPct} | ${t.yield300Pct ?? '-'} | ${t.yieldP50 ?? '-'} | ${t.pauseNoReplyPct ?? '-'} | ${t.bookingPct ?? '-'} | ${t.overlap500Pct} | ${t.replyP50 ?? '-'} |`);
  }
  const detail = ['', '| policy | emu | bed | SNR | scenario | n | pass % | false int. % | yield p50/p90 | ≤300 % | reply p50/p90 | jump-in % | booked % | overlap>500 % | phantom |', '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|'];
  for (const r of rows) detail.push(`| ${r.policy} | ${r.emu} | ${r.bed} | ${r.snr} | ${r.scenario} | ${r.n} | ${r.passPct} | ${r.falseIntPct} | ${r.yieldP50 ?? '-'}/${r.yieldP90 ?? '-'} | ${r.yield300Pct ?? '-'} | ${r.replyP50 ?? '-'}/${r.replyP90 ?? '-'} | ${r.jumpInPct ?? '-'} | ${r.completedPct ?? '-'} | ${r.overlap500Pct} | ${r.phantom} |`);
  const md = `# Noise lab report (${FULL ? 'full' : 'fast'})\n\nTargets at hospital babble, 5 dB SNR:\n\n${lines.join('\n')}\n${detail.join('\n')}\n`;
  writeFileSync(join(OUT, 'noise-lab.md'), md);
  console.log(`\n${lines.join('\n')}\n\n(${rows.length} rows, ${((Date.now() - t0) / 1000).toFixed(0)} s; detail in test/noise-lab/report/noise-lab.md)`);
}, 3_600_000);
