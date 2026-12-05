// Streaming telephone channel: 16 kHz float frames in, 8 kHz μ-law frames out (300–3400 Hz band,
// G.711). Stateful, so a call can be mixed frame by frame while the agent's echo depends on what the
// policy under test decided.

import { encodeMulaw } from '../../src/durable-objects/audio';
import { SR } from './dsp';

class Biquad {
  private x1 = 0; private x2 = 0; private y1 = 0; private y2 = 0;
  private b0: number; private b1: number; private b2: number; private a1: number; private a2: number;
  constructor(kind: 'lowpass' | 'highpass', f0: number, q = 0.707, sr = SR) {
    const w0 = 2 * Math.PI * f0 / sr, cos = Math.cos(w0), alpha = Math.sin(w0) / (2 * q);
    const a0 = 1 + alpha;
    const b = kind === 'lowpass' ? [(1 - cos) / 2, 1 - cos, (1 - cos) / 2] : [(1 + cos) / 2, -(1 + cos), (1 + cos) / 2];
    this.b0 = b[0]! / a0; this.b1 = b[1]! / a0; this.b2 = b[2]! / a0; this.a1 = -2 * cos / a0; this.a2 = (1 - alpha) / a0;
  }
  step(x: number): number {
    const y = this.b0 * x + this.b1 * this.x1 + this.b2 * this.x2 - this.a1 * this.y1 - this.a2 * this.y2;
    this.x2 = this.x1; this.x1 = x; this.y2 = this.y1; this.y1 = y;
    return y;
  }
}

export class TelephoneChannel {
  private chain = [new Biquad('highpass', 300), new Biquad('highpass', 300), new Biquad('lowpass', 3400), new Biquad('lowpass', 3400), new Biquad('lowpass', 3600)];

  /** 320 samples at 16 kHz → 160 μ-law bytes (20 ms). */
  frame(x: Float32Array): Uint8Array {
    const pcm = new Int16Array(x.length >> 1);
    for (let i = 0; i < x.length; i++) {
      let v = x[i]!;
      for (const f of this.chain) v = f.step(v);
      if (i & 1) pcm[i >> 1] = Math.max(-32768, Math.min(32767, Math.round(v * 32767)));
    }
    return encodeMulaw(pcm);
  }
}
