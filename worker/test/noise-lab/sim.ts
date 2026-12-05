// The noise lab's closed-loop call simulator.
//
// Every 20 ms: the caller's speech, the noise bed and the echo of whatever the agent is playing are
// mixed, sent through the telephone channel (300–3400 Hz, 8 kHz μ-law) and handed to the policy under
// test; the STT emulator advances on the same clock and talks to the policy's real STT adapter over a
// fake WebSocket. The policy decides when to stop the agent (yield) and when a caller turn is complete
// (commit). Timers are vitest fake timers, so a 10 s call runs in milliseconds and is deterministic.

import { vi } from 'vitest';
import { SR, activeRms, db, fromDb, rng } from './dsp';
import { TelephoneChannel } from './channel';
import { AGENT, speak, type Clip } from './speech';
import type { Bed } from './noise';
import { SttTap } from './tap';
import { DeepgramEmulator, SarvamEmulator, type Emulator, type EmuParams } from './stt-emulator';

export const FRAME_MS = 20;
const FRAME = SR * FRAME_MS / 1000;
/** Nominal active speech level of the caller and of the agent's playout, dBFS. */
const SPEECH_DBFS = -20;
/** LLM + TTS time from a committed turn to the agent's first audio (production Deepgram p50 ~1.0–1.1 s). */
export const REPLY_LATENCY_MS = 1000;
/** Speakerphone / hybrid echo path delay. */
const ECHO_DELAY_MS = 120;

export type Label = 'directed' | 'opener' | 'backchannel' | 'aside' | 'other_person';

export interface CallerUtt {
  text: string;
  voice: Parameters<typeof speak>[1];
  /** Seconds from call start; or scheduled by the scenario at run time. */
  at: number;
  label: Label;
  /** Level relative to the caller's nominal level, dB (an aside turned away from the phone: -6). */
  relDb?: number;
}

export interface Scheduled {
  clip: Clip; start: number; label: Label; gain: number; text: string;
  /** End of the clip, and end of its last voiced word (s). */
  end: number; vEnd: number;
}

export interface AgentClip { text: string; clip: Clip }

export interface SimEvent { t: number; kind: 'stop' | 'commit' | 'agent_start' | 'agent_end' | 'caller_start' | 'caller_end'; text?: string; label?: Label; audible?: boolean }

/** What a policy sees of the call and what it may do. */
export interface PolicyIO {
  /** ms since the call started (fake clock). */
  now(): number;
  agent: {
    /** Thinking or audible: the relay's agentActive. */
    busy(): boolean;
    /** Audio is playing on the line now. */
    playing(): boolean;
    /** ms since the current reply was requested (the relay's speakStartedAt). */
    sinceStart(): number;
    /** Text of the reply being spoken (one chunk), and whether it has finished playing. */
    current(): { text: string; done: boolean } | undefined;
    /** Ms of the current clip already played. */
    playedMs(): number;
    /** Ms of the current reply's audio played (0 while its reply is still being prepared). */
    replyAudioMs(): number;
    /** 20 ms levels (dBFS) of the current clip, for finding a word boundary. */
    clipLevels(): number[];
    /** Clears the carrier buffer: audio stops now. */
    stop(reason: string): void;
    /** Re-sends the rest of the interrupted clip from `fromMs` (a resumed reply). */
    resume(fromMs: number): void;
    /** What the agent said recently (echo detection). */
    spoken(): string;
    lastAudioEndAt(): number;
  };
  /** The caller's turn is complete: the agent will answer `text`. */
  commit(text: string): void;
  /** Fake fetch for the policy's STT adapter (wired to the emulator). */
  fetch: typeof fetch;
}

export interface Policy {
  name: string;
  open(io: PolicyIO): Promise<void>;
  audio(frame: Uint8Array): void;
  close(): void;
}

export interface Script {
  /** Caller utterances known up front. */
  caller: CallerUtt[];
  /** The agent is mid-reply when the call starts (agent-speaking scenarios). */
  agentAt?: { at: number; text: string };
  /** Called on every commit: the scenario plays the agent's reply and may schedule more caller speech. */
  onCommit?: (text: string, sim: Sim) => { reply?: string; caller?: CallerUtt[] } | void;
  /** Called when the agent finishes a reply. */
  onAgentDone?: (sim: Sim) => { caller?: CallerUtt[] } | void;
  /** Called every frame (e.g. a caller who says "hello?" when the agent went quiet mid-task). */
  onTick?: (sim: Sim) => { caller?: CallerUtt[] } | void;
  seconds: number;
}

export interface RunConfig {
  bed: Bed;
  /** Offset into the bed, s. */
  bedOffset: number;
  snrDb: number;
  /** Echo return loss, dB (20–30). */
  erlDb: number;
  stt: 'deepgram' | 'sarvam';
  emu?: Partial<EmuParams>;
  seed: number;
  /** --real: the provider's real socket instead of the emulator's, and frames paced in real time. */
  realFetch?: typeof fetch;
}

export class Sim {
  t = 0;            // ms
  events: SimEvent[] = [];
  utts: Scheduled[] = [];
  private channel = new TelephoneChannel();
  private noiseGain: number;
  private echoGain: number;
  private agentClip?: AgentClip & { start: number; pos: number; stoppedAt?: number };
  private pendingReply?: { at: number; text: string };
  private replyRequestedAt = -1e9;
  private spokenLog: { text: string; at: number }[] = [];
  private audioEndAt = -1e9;
  private emu: Emulator;
  readonly r: () => number;
  /** Numbers-only record of the STT's messages (calibration). */
  readonly tap = new SttTap(() => this.t);
  /** Frame energies of the caller (directed or not) and of everything else, for the emulator's per-word SNR. */
  readonly callerE: number[] = [];
  readonly interfE: number[] = [];
  readonly echoE: number[] = [];

  constructor(readonly script: Script, readonly cfg: RunConfig, readonly policy: Policy) {
    this.r = rng(cfg.seed);
    const speechRms = fromDb(SPEECH_DBFS);
    this.noiseGain = speechRms / fromDb(cfg.snrDb) / 0.1;      // beds are RMS 0.1
    this.echoGain = fromDb(-cfg.erlDb);
    const Emu = cfg.stt === 'sarvam' ? SarvamEmulator : DeepgramEmulator;
    this.emu = new Emu(this, cfg.emu ?? {});
    for (const u of script.caller) this.schedule(u);
    if (script.agentAt) this.pendingReply = { at: script.agentAt.at * 1000, text: script.agentAt.text };
  }

  /** dBFS of the noise bed at this SNR. */
  get noiseDb(): number { return db(0.1 * this.noiseGain); }

  schedule(u: CallerUtt) {
    const clip = speak(u.text, u.voice);
    const gain = fromDb(SPEECH_DBFS) / activeRms(clip.audio) * fromDb(u.relDb ?? 0);
    const s: Scheduled = { clip, start: u.at, label: u.label, gain, text: u.text, end: u.at + clip.audio.length / SR, vEnd: u.at + (clip.words[clip.words.length - 1]?.end ?? 0) };
    this.utts.push(s);
    this.emu.addUtterance(s);
  }

  // ── what the agent is doing ─────────────────────────────────────────────
  private playAgent(text: string) {
    const clip = speak(text, AGENT);
    const g = fromDb(SPEECH_DBFS) / activeRms(clip.audio);
    for (let i = 0; i < clip.audio.length; i++) clip.audio[i] *= g;
    this.agentClip = { text, clip, start: this.t, pos: 0 };
    this.spokenLog.push({ text, at: this.t });
    this.events.push({ t: this.t, kind: 'agent_start', text });
    this.emu.agentSpeaks(clip, this.t / 1000 + ECHO_DELAY_MS / 1000, this.echoGain);
  }

  /** Directed caller speech is playing or still scheduled. */
  get callerPending(): boolean { return this.utts.some(u => u.label === 'directed' && u.end * 1000 > this.t); }
  get agentBusy(): boolean { return this.agentPlaying || !!this.pendingReply; }

  get agentPlaying(): boolean { return !!this.agentClip && this.agentClip.stoppedAt === undefined && this.agentClip.pos < this.agentClip.clip.audio.length; }

  private io(): PolicyIO {
    return {
      now: () => this.t,
      agent: {
        busy: () => this.agentPlaying || !!this.pendingReply,
        playing: () => this.agentPlaying,
        sinceStart: () => this.t - this.replyRequestedAt,
        current: () => this.agentClip ? { text: this.agentClip.text, done: !this.agentPlaying } : undefined,
        playedMs: () => this.agentClip ? this.agentClip.pos / SR * 1000 : 0,
        replyAudioMs: () => this.pendingReply || !this.agentClip ? 0 : this.agentClip.pos / SR * 1000,
        clipLevels: () => {
          const a = this.agentClip?.clip.audio;
          if (!a) return [];
          const out: number[] = [];
          for (let i = 0; i + FRAME <= a.length; i += FRAME) { let e = 0; for (let j = i; j < i + FRAME; j++) e += a[j]! * a[j]!; out.push(10 * Math.log10(e / FRAME + 1e-10)); }
          return out;
        },
        stop: (reason) => {
          const audible = this.agentPlaying;
          this.pendingReply = undefined;
          if (this.agentClip && audible) { this.agentClip.stoppedAt = this.t; this.audioEndAt = this.t; this.emu.agentStops(this.t / 1000 + ECHO_DELAY_MS / 1000); }
          this.events.push({ t: this.t, kind: 'stop', text: reason, audible });
        },
        resume: (fromMs) => {
          const a = this.agentClip;
          if (!a || a.stoppedAt === undefined) return;
          a.pos = Math.min(a.clip.audio.length, Math.floor(fromMs / 1000 * SR));
          a.stoppedAt = undefined;
          this.events.push({ t: this.t, kind: 'agent_start', text: '(resume)' });
          this.emu.agentResumes(a.clip, a.pos, this.t / 1000 + ECHO_DELAY_MS / 1000, this.echoGain);
        },
        spoken: () => this.spokenLog.filter(s => this.t - s.at < 20_000).map(s => s.text).join(' '),
        lastAudioEndAt: () => this.audioEndAt,
      },
      commit: (text) => {
        this.events.push({ t: this.t, kind: 'commit', text });
        const out = this.script.onCommit?.(text, this);
        if (out?.caller) for (const u of out.caller) this.schedule(u);
        if (out?.reply) { this.pendingReply = { at: this.t + REPLY_LATENCY_MS, text: out.reply }; this.replyRequestedAt = this.t; }
      },
      fetch: (async (url: string) => {
        const res: any = this.cfg.realFetch ? await this.cfg.realFetch(url) : { webSocket: this.emu.socket(String(url)), status: 101 };
        this.tap.wrap(res.webSocket);
        return res;
      }) as unknown as typeof fetch,
    };
  }

  async run(): Promise<SimEvent[]> {
    const io = this.io();
    await this.policy.open(io);
    const wall0 = Date.now();
    const n = Math.floor(this.script.seconds * 1000 / FRAME_MS);
    const bed = this.cfg.bed.audio, off = Math.floor(this.cfg.bedOffset * SR);
    const delay = ECHO_DELAY_MS / 1000 * SR;
    const echoHist: Float32Array[] = [];
    for (let k = 0; k < n; k++) {
      this.t = k * FRAME_MS;
      if (this.pendingReply && this.t >= this.pendingReply.at) {
        const p = this.pendingReply; this.pendingReply = undefined;
        if (this.replyRequestedAt < 0) this.replyRequestedAt = this.t;
        this.playAgent(p.text);
      }
      const tickMore = this.script.onTick?.(this);
      if (tickMore?.caller) for (const u of tickMore.caller) this.schedule(u);
      const x = new Float32Array(FRAME);
      let ce = 0, ie = 0, ee = 0;
      // caller (and asides)
      for (const u of this.utts) {
        const a = Math.floor(u.start * SR) , i0 = k * FRAME - a;
        if (i0 + FRAME <= 0 || i0 >= u.clip.audio.length) continue;
        if (i0 <= 0 && i0 + FRAME > 0) this.events.push({ t: this.t, kind: 'caller_start', label: u.label, text: u.text });
        for (let i = 0; i < FRAME; i++) { const j = i0 + i; if (j >= 0 && j < u.clip.audio.length) { const v = u.clip.audio[j]! * u.gain; x[i] += v; ce += v * v; } }
        if (i0 + FRAME >= u.clip.audio.length) this.events.push({ t: this.t + FRAME_MS, kind: 'caller_end', label: u.label, text: u.text });
      }
      // noise
      for (let i = 0; i < FRAME; i++) { const v = bed[(off + k * FRAME + i) % bed.length]! * this.noiseGain; x[i] += v; ie += v * v; }
      // agent playout → echo (delayed)
      const play = new Float32Array(FRAME);
      if (this.agentPlaying) {
        const a = this.agentClip!;
        for (let i = 0; i < FRAME && a.pos < a.clip.audio.length; i++) play[i] = a.clip.audio[a.pos++]!;
        if (a.pos >= a.clip.audio.length) {
          this.audioEndAt = this.t + FRAME_MS;
          this.events.push({ t: this.t + FRAME_MS, kind: 'agent_end' });
          const more = this.script.onAgentDone?.(this);
          if (more?.caller) for (const u of more.caller) this.schedule(u);
        }
      }
      echoHist.push(play);
      const back = echoHist.length > delay / FRAME ? echoHist[echoHist.length - 1 - Math.round(delay / FRAME)]! : undefined;
      if (back) for (let i = 0; i < FRAME; i++) { const v = back[i]! * this.echoGain; x[i] += v; ee += v * v; }
      if (echoHist.length > 50) echoHist.shift();
      this.callerE.push(ce); this.interfE.push(ie); this.echoE.push(ee);
      const mulaw = this.channel.frame(x);
      this.policy.audio(mulaw);
      this.emu.tick(this.t / 1000, mulaw);
      if (this.cfg.realFetch) {
        const due = wall0 + (k + 1) * FRAME_MS;
        await new Promise(r => setTimeout(r, Math.max(0, due - Date.now())));
      } else await vi.advanceTimersByTimeAsync(FRAME_MS);
    }
    this.policy.close();
    return this.events;
  }
}
