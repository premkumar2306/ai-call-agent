// Prints one run's events: NOISE_LAB_TRACE=policy:bed:snr:scenario:trial npx vitest run --config test/noise-lab/vitest.config.ts trace
import { it, vi } from 'vitest';
import { writeFileSync } from 'node:fs';
import { rng } from './dsp';
import { makeBed, type BedName } from './noise';
import { Sim, type Script } from './sim';
import { buildScenario, score, type ScenarioName } from './scenarios';
import { POLICIES } from './lab.run';
import { SCENARIOS } from './scenarios';

it('trace', async () => {
  const [pid, bedName, snrS, scen, trialS] = (process.env.NOISE_LAB_TRACE ?? 'today-us:hospital:5:pause:0').split(':');
  const p = POLICIES.find(x => x.id === pid)!;
  const snr = Number(snrS), trial = Number(trialS), scenario = scen as ScenarioName;
  const seed = 1000 * trial + SCENARIOS.indexOf(scenario) * 17 + snr;
  const r = rng(seed);
  const pick = <T,>(xs: T[]) => xs[Math.floor(r() * xs.length)]!;
  const script = buildScenario(scenario, p.lang, pick, r) as Script & { pauseB?: string };
  const bed = makeBed(bedName as BedName, 90, 1 + (trial % 2));
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] });
  vi.setSystemTime(1_700_000_000_000);
  const sim = new Sim(script, { bed, bedOffset: r() * (90 - script.seconds - 1), snrDb: snr, erlDb: 20 + r() * 10, stt: p.stt, seed, emu: {} }, p.make());
  if (script.pauseB) { const a = sim.utts[0]!; sim.schedule({ text: script.pauseB, voice: script.caller[0]!.voice, at: a.vEnd + 1.2, label: 'directed' }); }
  const msgs: string[] = [];
  const emu = (sim as any).emu; const ws = emu.ws; const orig = ws.emit.bind(ws);
  ws.emit = (m: any) => { msgs.push(`${(sim.t / 1000).toFixed(2)} STT ${m.type} ${m.is_final ? 'F' : ''}${m.speech_final ? 'SF' : ''} ${m.channel?.alternatives?.[0]?.transcript ?? m.data?.transcript ?? m.data?.signal_type ?? ''} ${m.channel ? 'c=' + m.channel.alternatives[0].confidence.toFixed(2) + ' d=' + m.duration.toFixed(2) : ''}`); orig(m); };
  const ev = await sim.run();
  vi.useRealTimers();
  const lines = [...msgs, ...ev.map(e => `${(e.t / 1000).toFixed(2)} SIM ${e.kind} ${e.label ?? ''} ${e.audible === undefined ? '' : e.audible ? 'audible' : 'silent'} ${e.text ?? ''}`)];
  lines.sort((a, b) => parseFloat(a) - parseFloat(b));
  writeFileSync('/tmp/claude-0/s/596088445083/scratchpad/trace.txt', lines.join('\n') + '\n' + JSON.stringify(score(scenario, sim, ev, script)) + '\n' + sim.utts.map(u => `${u.label} ${u.start.toFixed(2)}-${u.vEnd.toFixed(2)} ${u.text}`).join(' | '));
  console.log(JSON.stringify(score(scenario, sim, ev, script)));
  console.log('utts', sim.utts.map(u => `${u.label} ${u.start.toFixed(2)}-${u.vEnd.toFixed(2)} ${u.text}`).join(' | '));
});
