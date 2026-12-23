// NOISE_LAB_TRACE=1 npx vitest run --config test/noise-lab/vitest.config.ts trace-spk.run
// Prints the event timeline of failing trials (numbers and synthetic lab text only).
import { it } from 'vitest';
import { appendFileSync, writeFileSync } from 'node:fs';
const OUT = process.env.TRACE_OUT ?? '/tmp/trace.txt';
const log = (x: string) => appendFileSync(OUT, x + '\n');
import { POLICIES, runOne, type Condition } from './lab.run';
import { hasEspeak } from './speech';

it.skipIf(!hasEspeak() || !process.env.NOISE_LAB_TRACE)('trace', async () => {
  const p = POLICIES.find(x => x.id === (process.env.TRACE_POLICY ?? 'engine-us-spk'))!;
  const beds = (process.env.TRACE_BEDS ?? 'ring,pa').split(',');
  const scen = (process.env.TRACE_SCEN ?? 'noise_only,backchannel,booking,interrupt').split(',');
  const counts: Record<string, number> = {};
  writeFileSync(OUT, '');
  for (const bed of beds) for (const snr of [10, 5, 0]) for (const s of scen) for (let k = 0; k < Number(process.env.TRACE_TRIALS ?? 6); k++) {
    const c = { bed, snr, trials: 1 } as Condition;
    const { outcome } = await runOne(p, c, s as never, k, 1);
    if (process.env.TRACE_ALL_FAILS ? !outcome.pass : outcome.falseInterrupts) {
      const ev = (outcome as any).events ?? [];
      const why = (outcome as any).why ?? '';
      counts[`${bed}/${s}`] = (counts[`${bed}/${s}`] ?? 0) + 1;
      log(`FAIL ${bed} ${snr}dB ${s} #${k} ${why} ${JSON.stringify({ ...outcome, events: undefined }).slice(0, 220)}`);
      for (const e of ev) log(`   ${e}`);
    }
  }
  log('COUNTS', JSON.stringify(counts));
}, 600_000);
