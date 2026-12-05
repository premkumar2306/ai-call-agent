// Lab-side speech detectors (WASM dev deps) as engine FrameDetectors: WebRTC VAD (fvad) and RNNoise.
import { mulawToLinear } from '../../src/durable-objects/audio';
import type { FrameDetector } from '../../src/services/turn-taking/speech-check';

export async function webrtcVad(mode = 2): Promise<FrameDetector> {
  const mod: any = await import('@echogarden/fvad-wasm');
  const m = await (mod.default ?? mod)();
  const inst = m._fvad_new();
  m._fvad_set_mode(inst, mode);
  m._fvad_set_sample_rate(inst, 8000);
  const ptr = m._malloc(160 * 2);
  return {
    push(b, o, n) {
      const h = new Int16Array(m.HEAP16.buffer, ptr, n);
      for (let i = 0; i < n; i++) h[i] = mulawToLinear(b[o + i]!);
      return m._fvad_process(inst, ptr, n) === 1;
    },
  };
}

/** RNNoise's VAD probability per 10 ms (48 kHz) frame; 8 kHz → 48 kHz by linear interpolation. */
export async function rnnoiseVad(threshold = 0.5): Promise<FrameDetector & { prob: number }> {
  const rn: any = await import('@jitsi/rnnoise-wasm');
  const m = await rn.createRNNWasmModuleSync();
  const st = m._rnnoise_create(0);
  const ptr = m._malloc(480 * 4);
  let last = 0;
  const self = {
    prob: 0,
    push(b: Uint8Array, o: number, n: number) {
      const x = new Float32Array(n);
      for (let i = 0; i < n; i++) x[i] = mulawToLinear(b[o + i]!);
      let p = 0;
      for (let half = 0; half < n / 80; half++) {   // 80 samples @ 8 kHz = 480 @ 48 kHz
        const base = m.HEAPF32 as Float32Array;
        for (let j = 0; j < 480; j++) {
          const pos = half * 80 + j / 6, i0 = Math.floor(pos), f = pos - i0;
          const a = i0 === 0 ? last : x[i0 - 1]!, c = x[i0]!;
          base[(ptr >> 2) + j] = a * (1 - f) + c * f;   // 1-sample delay keeps it causal
        }
        p = Math.max(p, m._rnnoise_process_frame(st, ptr, ptr));
      }
      last = x[n - 1]!;
      self.prob = p;
      return p >= threshold;
    },
  };
  return self;
}
