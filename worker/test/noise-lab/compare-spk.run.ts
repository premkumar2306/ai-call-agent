// NOISE_LAB_TRACE=1 npx vitest run --config test/noise-lab/vitest.config.ts compare-spk.run
// Same seeds, engine vs engine + speaker lock: prints trials whose outcome differs (lab text only).
import { it } from 'vitest';
import { appendFileSync, writeFileSync } from 'node:fs';
import { POLICIES, runOne, type Condition } from './lab.run';
import { hasEspeak } from './speech';
const OUT = process.env.TRACE_OUT ?? '/tmp/compare.txt';
const log = (x: string) => appendFileSync(OUT, x + '\n');

it.skipIf(!hasEspeak() || !process.env.NOISE_LAB_TRACE)('compare', async () => {
  writeFileSync(OUT, '');
  const a = POLICIES.find(x => x.id === 'engine-us')!, b = POLICIES.find(x => x.id === 'engine-us-spk')!;
  const beds = (process.env.TRACE_BEDS ?? 'hospital,cry').split(',');
  const scen = (process.env.TRACE_SCEN ?? 'interrupt,booking,side_talk').split(',');
  for (const bed of beds) for (const snr of [10, 5]) for (const s of scen) for (let k = 0; k < Number(process.env.TRACE_TRIALS ?? 8); k++) {
    const c = { bed, snr, trials: 1 } as Condition;
    const ra = (await runOne(a, c, s as never, k, 1)).outcome as any, rb = (await runOne(b, c, s as never, k, 1)).outcome as any;
    const key = (o: any) => `pass=${o.pass} false=${o.falseInterrupts} overlap=${Math.round(o.maxOverlapMs)} yield=${o.yieldMs === undefined ? '-' : Math.round(o.yieldMs)}`;
    log(`ROW ${bed} ${snr} ${s} ${k} | ${key(ra)} | ${key(rb)}`);
    if (key(ra) !== key(rb)) {
      log(`DIFF ${bed} ${snr}dB ${s} #${k}\n  engine: ${key(ra)}\n  lock:   ${key(rb)}`);
      for (const e of rb.events ?? []) log(`     ${e}`);
    }
  }
}, 900_000);
