// Event traces for debugging (numbers, lab text only):
//   NOISE_LAB_TRACE=policy:bed:snr:scenario:trials[:fail] npx vitest run --config test/noise-lab/vitest.config.ts trace.run
// `trials` is one number or a range ("0-11"); with ":fail" only failing trials are written.
// Output: test/noise-lab/report/trace.txt (gitignored). Same seeds as the lab, so trial k is lab trial k.
import { it, vi } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { rng } from './dsp';
import { makeBed, type BedName } from './noise';
import { Sim, type Script } from './sim';
import { SCENARIOS, buildScenario, score, type ScenarioName } from './scenarios';
import { POLICIES } from './lab.run';

it.skipIf(!process.env.NOISE_LAB_TRACE)('trace', async () => {
  const [pid, bedName, snrS, scen, trialsS, mode] = process.env.NOISE_LAB_TRACE!.split(':');
  const p = POLICIES.find(x => x.id === pid)!;
  const snr = Number(snrS), scenario = scen as ScenarioName;
  const [a, b] = trialsS!.split('-').map(Number);
  const out: string[] = [];
  (globalThis as any).__ttDebug = (x: unknown) => out.push('DBG ' + JSON.stringify(x));
  for (let trial = a!; trial <= (b ?? a!); trial++) {
    const seed = 1000 * trial + SCENARIOS.indexOf(scenario) * 17 + snr;
    const r = rng(seed);
    const pick = <T,>(xs: T[]) => xs[Math.floor(r() * xs.length)]!;
    const script = buildScenario(scenario, p.lang, pick, r) as Script & { pauseB?: string };
    const bed = makeBed(bedName as BedName, 90, 1 + (trial % 2));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] });
    vi.setSystemTime(1_700_000_000_000);
    const sim = new Sim(script, { bed, bedOffset: r() * (90 - script.seconds - 1), snrDb: snr, erlDb: 20 + r() * 10, stt: p.stt, seed, emu: { spuriousScale: 1, echoScale: 1 } }, p.make());
    if (script.pauseB) { const u = sim.utts[0]!; sim.schedule({ text: script.pauseB, voice: script.caller[0]!.voice, at: u.vEnd + 1.2, label: 'directed' }); }
    const msgs: string[] = [];
    const ws = (sim as any).emu.ws; const orig = ws.emit.bind(ws);
    ws.emit = (m: any) => { if (m.type !== 'SpeechStarted' && m.type !== 'UtteranceEnd') msgs.push(`${(sim.t / 1000).toFixed(2)} STT ${m.is_final ? 'F' : ''}${m.speech_final ? 'SF' : ''} ${m.channel?.alternatives?.[0]?.transcript ?? m.data?.transcript ?? m.data?.signal_type ?? m.type} ${m.channel ? 'c=' + m.channel.alternatives[0].confidence.toFixed(2) : ''}`); orig(m); };
    const ev = await sim.run();
    vi.useRealTimers();
    const sc = score(scenario, sim, ev, script);
    if (mode === 'fail' && sc.pass) continue;
    const lines = [...msgs, ...ev.map(e => `${(e.t / 1000).toFixed(2)} SIM ${e.kind} ${e.label ?? ''} ${e.audible === undefined ? '' : e.audible ? 'audible' : 'silent'} ${e.text ?? ''}`)];
    lines.sort((x, y) => parseFloat(x) - parseFloat(y));
    out.push(`=== trial ${trial} ${JSON.stringify(sc)}`, sim.utts.map(u => `${u.label} ${u.start.toFixed(2)}-${u.vEnd.toFixed(2)} ${u.text}`).join(' | '), ...lines);
  }
  const dir = join(dirname(fileURLToPath(import.meta.url)), 'report');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'trace.txt'), out.join('\n') + '\n');
}, 3_600_000);
