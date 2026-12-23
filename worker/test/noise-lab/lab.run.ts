// npm run noise:lab                fast subset (CI), offline with the STT emulator
// npm run noise:lab -- --full      every bed × SNR 20/10/5/0, more trials
// npm run noise:lab -- --real      the owner's machine: the same scenarios through the REAL Deepgram
//                                  streaming STT (keys from the repo-root .env or worker/.dev.vars),
//                                  in real time; add --flux and/or --sarvam for those variants.
// NOISE_LAB_POLICIES=today-us,today-in   choose policies; NOISE_LAB_EMU=0.5,1,2 spurious-word sensitivity
// NOISE_LAB_EMU_PARAMS='{"endpointLagMs":1500}'   override emulator parameters (fitting to calibration-real.json)
//
// Writes test/noise-lab/report/noise-lab[-real].{md,json} and calibration[-real].json: numbers only,
// never audio, transcripts or keys.

import { expect, it, vi } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rng } from './dsp';
import { BED_NAMES, makeBed, type BedName } from './noise';
import { hasEspeak } from './speech';
import { Sim, type Policy, type Script } from './sim';
import { DEFAULT_EMU } from './stt-emulator';
import { SCENARIOS, buildScenario, score, type Lang, type Outcome, type ScenarioName } from './scenarios';
import { baselinePolicy } from './baseline';
import { enginePolicy } from './engine-policy';
import { ONSET } from '../../src/services/turn-taking/engine';
import { calibrate, summarise, type CalibrationSample } from './tap';
import { loadKeys, realFetch, requireKeys } from './real';

if (process.env.NOISE_LAB_ONSET) Object.assign(ONSET, JSON.parse(process.env.NOISE_LAB_ONSET));   // threshold sweeps
const EMU_PARAMS: Partial<typeof DEFAULT_EMU> = JSON.parse(process.env.NOISE_LAB_EMU_PARAMS ?? '{}');   // emulator fitting
const FULL = process.env.NOISE_LAB_FULL === '1';
const REAL = process.env.NOISE_LAB_REAL === '1';
const FLUX = process.env.NOISE_LAB_FLUX === '1';
const SARVAM = process.env.NOISE_LAB_SARVAM === '1';
const TRIALS = Number(process.env.NOISE_LAB_TRIALS ?? 4);
const OUT = join(dirname(fileURLToPath(import.meta.url)), 'report');

export interface PolicySpec { id: string; lang: Lang; stt: 'deepgram' | 'sarvam'; make: () => Policy; realOnly?: boolean }
export const POLICIES: PolicySpec[] = [
  { id: 'today-us', lang: 'en', stt: 'deepgram', make: () => baselinePolicy({ stt: 'deepgram', level: 'normal', endpointing: 'normal', lang: 'en' }) },
  { id: 'today-in', lang: 'en-in', stt: 'deepgram', make: () => baselinePolicy({ stt: 'deepgram', level: 'low', endpointing: 'patient', lang: 'en' }) },
  { id: 'engine-in', lang: 'en-in', stt: 'deepgram', make: () => enginePolicy({ stt: 'deepgram', lang: 'en', level: 'low', patient: true }) },
  { id: 'engine-us', lang: 'en', stt: 'deepgram', make: () => enginePolicy({ stt: 'deepgram', lang: 'en' }) },
  // Speaker lock: Deepgram speaker labels (emulated, diarErr wrong), only the main caller cuts the agent off.
  { id: 'engine-in-spk', lang: 'en-in', stt: 'deepgram', make: () => enginePolicy({ stt: 'deepgram', lang: 'en', level: 'low', patient: true, speakerLock: true }) },
  { id: 'engine-us-spk', lang: 'en', stt: 'deepgram', make: () => enginePolicy({ stt: 'deepgram', lang: 'en', speakerLock: true }) },
  // Without the early Finalize (the engine as deployed before it), for comparison.
  { id: 'engine-us-nofin', lang: 'en', stt: 'deepgram', make: () => enginePolicy({ stt: 'deepgram', lang: 'en', earlyFinalize: false }) },
  { id: 'engine-in-nofin', lang: 'en-in', stt: 'deepgram', make: () => enginePolicy({ stt: 'deepgram', lang: 'en', level: 'low', patient: true, earlyFinalize: false }) },
  { id: 'today-sarvam', lang: 'hi', stt: 'sarvam', make: () => baselinePolicy({ stt: 'sarvam', level: 'low', endpointing: 'patient', lang: 'hi-en' }) },
  // Flux isn't emulated: --real --flux only.
  { id: 'today-flux', lang: 'en', stt: 'deepgram', realOnly: true, make: () => baselinePolicy({ stt: 'flux', level: 'normal', endpointing: 'normal', lang: 'en' }) },
  { id: 'engine-sarvam', lang: 'hi', stt: 'sarvam', make: () => enginePolicy({ stt: 'sarvam', lang: 'hi-en', level: 'low', patient: true }) },
  { id: 'engine-flux', lang: 'en', stt: 'deepgram', realOnly: true, make: () => enginePolicy({ stt: 'flux', lang: 'en' }) },
];

/** Which policies run: --real runs Deepgram nova-3 (US and India, today and engine), plus Flux / Sarvam on request. */
function selected(): PolicySpec[] {
  const want = process.env.NOISE_LAB_POLICIES?.split(',');
  if (want) return POLICIES.filter(p => want.includes(p.id));
  if (REAL) return POLICIES.filter(p => ['today-us', 'today-in', 'engine-in', 'engine-us'].includes(p.id) || (FLUX && p.id.endsWith('-flux')) || (SARVAM && p.id.endsWith('-sarvam')));
  if (FULL) return POLICIES.filter(p => !p.realOnly);
  // Fast (CI): India today vs the engine (India and US settings).
  return POLICIES.filter(p => ['today-in', 'engine-in', 'engine-us'].includes(p.id));
}

export interface Condition { bed: BedName; snr: number; trials: number; target?: boolean }
const CONDITIONS: Condition[] = REAL
  // Real time and billed: the target condition plus a quiet-room reference.
  ? [{ bed: 'hospital', snr: 5, trials: TRIALS, target: true }, { bed: 'hospital', snr: 20, trials: Math.max(1, TRIALS >> 1) }]
  : FULL
  ? [{ bed: 'hospital', snr: 5, trials: 40, target: true },
     ...BED_NAMES.flatMap(bed => [20, 10, 5, 0].map(snr => ({ bed, snr, trials: 4 })))]
  : (process.env.NOISE_LAB_CONDITIONS ? JSON.parse(process.env.NOISE_LAB_CONDITIONS) : [{ bed: 'hospital', snr: 5, trials: 12, target: true }, { bed: 'hospital', snr: 20, trials: 3 }, { bed: 'hospital', snr: 0, trials: 3 }]);
/**
 * --gate (CI): regression floors for the engine at hospital babble 5 dB, set a margin below what it
 * measures now. The design targets (≤ 2% false, ≥ 95% yield …) are reported, not gated, until met.
 */
export const GATE = { falseInterruptPct: 14, yield300Pct: 70, pauseNoReplyPct: 90, bookingPct: 90, overlap500Pct: 55 };   // re-baselined on the fitted emulator
const EMU_SCALES = (process.env.NOISE_LAB_EMU ?? '1').split(',').map(Number);
const BED_SECONDS = 90;

const keys = REAL ? loadKeys() : {};
let audioSeconds = 0;

export async function runOne(p: PolicySpec, c: Condition, scenario: ScenarioName, trial: number, spuriousScale: number): Promise<{ outcome: Outcome; cal: CalibrationSample }> {
  const seed = 1000 * trial + SCENARIOS.indexOf(scenario) * 17 + c.snr;
  const r = rng(seed);
  const pick = <T>(xs: T[]) => xs[Math.floor(r() * xs.length)]!;
  const script = buildScenario(scenario, p.lang, pick, r) as Script & { pauseB?: string };
  const bed = makeBed(c.bed, BED_SECONDS, 1 + (trial % 2));
  if (!REAL) {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] });
    vi.setSystemTime(1_700_000_000_000);
  }
  try {
    const sim = new Sim(script, {
      bed, bedOffset: r() * (BED_SECONDS - script.seconds - 1), snrDb: c.snr, erlDb: 20 + r() * 10,
      stt: p.stt, seed, emu: { ...EMU_PARAMS, spuriousScale: (EMU_PARAMS.spuriousScale ?? DEFAULT_EMU.spuriousScale) * spuriousScale, echoScale: (EMU_PARAMS.echoScale ?? DEFAULT_EMU.echoScale) * spuriousScale },
      ...(REAL ? { realFetch: realFetch(keys) } : {}),
    }, p.make());
    if (script.pauseB) {
      // Exactly 1.2 s of silence after part A's last word.
      const a = sim.utts[0]!;
      sim.schedule({ text: script.pauseB, voice: script.caller[0]!.voice, at: a.vEnd + 1.2, label: 'directed' });
    }
    const ev = await sim.run();
    audioSeconds += script.seconds;
    const outcome = score(scenario, sim, ev, script);
    if (process.env.NOISE_LAB_TRACE) Object.assign(outcome, { events: [
      ...sim.utts.map(u => ({ t: Math.round(u.start * 1000), s: `utt ${u.label} "${u.text.slice(0, 40)}" until ${Math.round(u.vEnd * 1000)}` })),
      ...ev.filter(e => e.kind !== 'caller_start' && e.kind !== 'caller_end').map(e => ({ t: Math.round(e.t), s: `${e.kind}${e.audible === false ? ' (silent)' : ''} ${e.label ?? ''} ${(e.text ?? '').slice(0, 50)}` })),
    ].sort((x, y) => x.t - y.t).map(x => `${x.t} ${x.s}`) });
    return { outcome, cal: calibrate(sim.tap, sim.utts, script.seconds) };
  } finally {
    if (!REAL) vi.useRealTimers();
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

it.skipIf(!hasEspeak() || !!process.env.NOISE_LAB_TRACE)('noise lab', async () => {
  const policies = selected();
  if (REAL) requireKeys(keys, [...(policies.some(p => p.stt === 'deepgram') ? ['deepgram' as const] : []), ...(policies.some(p => p.stt === 'sarvam') ? ['sarvam' as const] : [])]);
  const emus = REAL ? [1] : EMU_SCALES;
  const rows: Row[] = [];
  const cal: Record<string, CalibrationSample[]> = {};
  const t0 = Date.now();
  for (const emu of emus) for (const p of policies) for (const c of CONDITIONS) for (const s of SCENARIOS) {
    if (!c.target && s === 'booking' && !FULL) continue;
    const os: Outcome[] = [];
    // Booking is the long one (up to 75 s): fewer trials when it is real time.
    const trials = REAL && s === 'booking' ? Math.max(1, c.trials >> 1) : c.trials;
    for (let k = 0; k < trials; k++) {
      const { outcome, cal: sample } = await runOne(p, c, s, k, emu);
      os.push(outcome);
      if (emu === 1) (cal[`${p.stt}:${p.id}:${c.bed}:${c.snr}`] ??= []).push(sample);
      if (REAL) console.log(`[noise:lab --real] ${p.id} ${c.bed} ${c.snr} dB ${s} #${k + 1}/${trials}: ${outcome.pass ? 'pass' : 'fail'} (${Math.round(audioSeconds / 60)} min of audio so far)`);
    }
    rows.push(aggregate(p.id, c, s, emu, os));
  }
  const suffix = REAL ? '-real' : '';
  mkdirSync(OUT, { recursive: true });
  writeFileSync(join(OUT, `calibration${suffix}.json`), JSON.stringify(Object.fromEntries(Object.entries(cal).map(([k, v]) => [k, summarise(v)])), null, 1));
  writeFileSync(join(OUT, `noise-lab${suffix}.json`), JSON.stringify(rows, null, 1));
  const lines = ['| policy | emu | false int. % (≤2) | yield ≤300 ms % (≥95) | yield p50 ms | no reply in pause % (≥90) | booking % (≥95) | overlap>500 ms % (0) | question reply p50 ms |', '|---|---|---|---|---|---|---|---|---|'];
  for (const emu of emus) for (const p of policies) {
    const t = targets(rows, p.id, emu);
    lines.push(`| ${p.id} | ${emu} | ${t.falseInterruptPct} | ${t.yield300Pct ?? '-'} | ${t.yieldP50 ?? '-'} | ${t.pauseNoReplyPct ?? '-'} | ${t.bookingPct ?? '-'} | ${t.overlap500Pct} | ${t.replyP50 ?? '-'} |`);
  }
  const detail = ['', '| policy | emu | bed | SNR | scenario | n | pass % | false int. % | yield p50/p90 | ≤300 % | reply p50/p90 | jump-in % | booked % | overlap>500 % | phantom |', '|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|'];
  for (const r of rows) detail.push(`| ${r.policy} | ${r.emu} | ${r.bed} | ${r.snr} | ${r.scenario} | ${r.n} | ${r.passPct} | ${r.falseIntPct} | ${r.yieldP50 ?? '-'}/${r.yieldP90 ?? '-'} | ${r.yield300Pct ?? '-'} | ${r.replyP50 ?? '-'}/${r.replyP90 ?? '-'} | ${r.jumpInPct ?? '-'} | ${r.completedPct ?? '-'} | ${r.overlap500Pct} | ${r.phantom} |`);
  const md = `# Noise lab report (${REAL ? 'real STT' : FULL ? 'full' : 'fast'})\n\nTargets at hospital babble, 5 dB SNR:\n\n${lines.join('\n')}\n${detail.join('\n')}\n`;
  writeFileSync(join(OUT, `noise-lab${suffix}.md`), md);
  if (process.env.NOISE_LAB_GATE === '1') {
    const t = targets(rows, 'engine-in');
    const misses = [
      t.falseInterruptPct > GATE.falseInterruptPct && `false interruptions ${t.falseInterruptPct}% > ${GATE.falseInterruptPct}%`,
      (t.yield300Pct ?? 0) < GATE.yield300Pct && `yield ≤ 300 ms ${t.yield300Pct}% < ${GATE.yield300Pct}%`,
      (t.pauseNoReplyPct ?? 0) < GATE.pauseNoReplyPct && `no reply in pause ${t.pauseNoReplyPct}% < ${GATE.pauseNoReplyPct}%`,
      (t.bookingPct ?? 0) < GATE.bookingPct && `booking ${t.bookingPct}% < ${GATE.bookingPct}%`,
      t.overlap500Pct > GATE.overlap500Pct && `overlap > 500 ms in ${t.overlap500Pct}% > ${GATE.overlap500Pct}%`,
    ].filter(Boolean);
    expect(misses, 'engine regressed in the noise lab (hospital babble, 5 dB)').toEqual([]);
  }
  console.log(`\n${lines.join('\n')}\n\n(${rows.length} rows, ${((Date.now() - t0) / 1000).toFixed(0)} s, ${(audioSeconds / 60).toFixed(1)} min of call audio; detail in test/noise-lab/report/noise-lab${suffix}.md, calibration in calibration${suffix}.json)`);
}, 4 * 3_600_000);
