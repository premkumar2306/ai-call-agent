#!/usr/bin/env node
// npm run noise:lab [-- --full | --gate | --real [--flux] [--sarvam] [--trials=N] | --wavs]
// Flags become environment variables for the vitest run (vitest itself rejects unknown flags).
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const env = { ...process.env };
for (const a of args) {
  if (a === '--full') env.NOISE_LAB_FULL = '1';
  else if (a === '--real') env.NOISE_LAB_REAL = '1';
  else if (a === '--flux') env.NOISE_LAB_FLUX = '1';
  else if (a === '--sarvam') env.NOISE_LAB_SARVAM = '1';
  else if (a.startsWith('--trials=')) env.NOISE_LAB_TRIALS = a.slice(9);
  else if (a === '--gate') env.NOISE_LAB_GATE = '1';
  else if (a === '--wavs') env.NOISE_LAB_WAVS = '1';   // test-call WAVs only (scripts/noisy-call-test.sh)
  else { console.error(`noise:lab: unknown option ${a}`); process.exit(2); }
}
const worker = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const r = spawnSync('npx', ['vitest', 'run', '--config', 'test/noise-lab/vitest.config.ts', env.NOISE_LAB_WAVS ? 'call-wavs.run' : 'lab.run'], { cwd: worker, env, stdio: 'inherit' });
process.exit(r.status ?? 1);
