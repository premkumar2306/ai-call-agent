// Dependency-free spectral speech check for the TurnTakingEngine's detector (never the STT stream).
// Per 20 ms frame of 8 kHz μ-law: a 256-point FFT over the last 32 ms, then two cheap features over the
// 300–3400 Hz band: spectral flatness (noise-like → high) and the share of power in the strongest
// peak (a beep, chime or whistle → high). A frame is "speech-like" when it is neither flat nor tonal.
import { mulawToLinear } from '../../durable-objects/audio';

const N = 256, LO = 10, HI = 109;           // 31.25 Hz bins: 312 Hz … 3406 Hz
const FLAT_MAX = 0.35;                      // above this the spectrum is noise-like
const TONAL_MIN = 0.55;                     // one peak (±2 bins) holding this share of the band's power

const HANN = new Float64Array(N).map((_, i) => 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (N - 1)));
const COS = new Float64Array(N / 2).map((_, i) => Math.cos(2 * Math.PI * i / N));
const SIN = new Float64Array(N / 2).map((_, i) => -Math.sin(2 * Math.PI * i / N));
const REV = new Uint16Array(N).map((_, i) => { let r = 0; for (let b = 0; b < 8; b++) if (i & (1 << b)) r |= 1 << (7 - b); return r; });

/** In-place radix-2 FFT of N points. */
function fft(re: Float64Array, im: Float64Array): void {
  for (let i = 0; i < N; i++) { const j = REV[i]!; if (j > i) { [re[i], re[j]] = [re[j]!, re[i]!]; [im[i], im[j]] = [im[j]!, im[i]!]; } }
  for (let size = 2; size <= N; size <<= 1) {
    const half = size >> 1, step = N / size;
    for (let s = 0; s < N; s += size) {
      for (let k = 0, t = 0; k < half; k++, t += step) {
        const a = s + k, b = a + half;
        const xr = re[b]! * COS[t]! - im[b]! * SIN[t]!, xi = re[b]! * SIN[t]! + im[b]! * COS[t]!;
        re[b] = re[a]! - xr; im[b] = im[a]! - xi; re[a] = re[a]! + xr; im[a] = im[a]! + xi;
      }
    }
  }
}

/** Per-frame speech/non-speech decision: SpeechCheck, or a lab-side WASM detector. */
export interface FrameDetector { push(b: Uint8Array, o: number, n: number): boolean }

export interface FrameFeatures { flatness: number; tonal: number; speechLike: boolean }

export class SpeechCheck implements FrameDetector {
  private buf = new Float64Array(N);
  private re = new Float64Array(N);
  private im = new Float64Array(N);
  private pw = new Float64Array(HI - LO);

  /** `n` μ-law bytes (one 20 ms frame) starting at `o`. */
  features(b: Uint8Array, o: number, n: number): FrameFeatures {
    this.buf.copyWithin(0, n);
    for (let i = 0; i < n; i++) this.buf[N - n + i] = mulawToLinear(b[o + i]!);
    for (let i = 0; i < N; i++) { this.re[i] = this.buf[i]! * HANN[i]!; this.im[i] = 0; }
    fft(this.re, this.im);
    let sum = 0, logSum = 0, peak = 0, peakAt = 0;
    for (let k = LO; k < HI; k++) {
      const p = this.re[k]! ** 2 + this.im[k]! ** 2 + 1e-3;
      this.pw[k - LO] = p; sum += p; logSum += Math.log(p);
      if (p > peak) { peak = p; peakAt = k - LO; }
    }
    const bins = HI - LO;
    let top = 0;
    for (let k = Math.max(0, peakAt - 2); k <= Math.min(bins - 1, peakAt + 2); k++) top += this.pw[k]!;
    const flatness = Math.exp(logSum / bins) / (sum / bins);
    const tonal = top / sum;
    return { flatness, tonal, speechLike: flatness < FLAT_MAX && tonal < TONAL_MIN };
  }

  push(b: Uint8Array, o: number, n: number): boolean { return this.features(b, o, n).speechLike; }
}
