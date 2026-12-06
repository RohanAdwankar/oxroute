export const RATE = 16000;
const FRAME = 512;
const FRAME_S = FRAME / RATE;
const frames = (seconds: number) => Math.round(seconds / FRAME_S);
const PREROLL = frames(0.5);
const HANGOVER = frames(0.2);
const MIN_VOICED = frames(0.3);
const UTTERANCE_END = frames(0.7);
const MAX_UTTERANCE = frames(25);
const PARTIAL_EVERY = frames(1);
const VOICE_ON = 0.5;
const VOICE_OFF = 0.35;
const MIN_LOGPROB = -1;
const MAX_COMPRESSION = 2.4;

export type Recognizer = {
  /** Speech probability of one 512 sample frame; the model carries state from frame to frame until `resetVad`. */
  vad(frame: Float32Array): Promise<number>;
  resetVad(): void;
  /** Whisper text and the mean log probability of the tokens it chose; a `draft` is only shown while speaking, so a faster, rougher model may serve it. */
  transcribe(audio: Float32Array, draft: boolean): Promise<{ text: string; logprob: number }>;
};
export type Heard = { speech: true } | { partial: string; ms: number } | { final: string; ms: number } | { error: string };

const compressionRatio = async (text: string) => {
  const bytes = new TextEncoder().encode(text);
  const packed = await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream("deflate-raw"))).arrayBuffer();
  return bytes.length / packed.byteLength;
};

/** Finds voiced utterances in a 16 kHz stream with a voice activity model and transcribes only those, emitting a partial transcript about every second while one is going on and the final text once it has been quiet for 0.7s. Segments Whisper rates as unlikely (low token probability, repetitive output) are dropped. */
export function createListener(recognizer: Recognizer, emit: (heard: Heard) => void) {
  let carry = new Float32Array(0);
  let queue = Promise.resolve();
  let gate = Promise.resolve();
  let epoch = 0;
  let preroll: Float32Array[] = [];
  let utterance: Float32Array[] | undefined;
  let voiced = 0, silent = 0, sincePartial = 0, partialRunning = false;

  const fail = (cause: unknown) => emit({ error: cause instanceof Error ? cause.message : String(cause) });
  const hear = async (audio: Float32Array, draft: boolean) => {
    const at = performance.now();
    const { text, logprob } = await recognizer.transcribe(audio, draft);
    const heard = text.trim();
    return { text: heard && logprob >= MIN_LOGPROB && await compressionRatio(heard) <= MAX_COMPRESSION ? heard : "", ms: Math.round(performance.now() - at) };
  };
  const audioOf = () => {
    const kept = utterance!.slice(0, utterance!.length - Math.max(0, silent - HANGOVER));
    const audio = new Float32Array(kept.length * FRAME);
    kept.forEach((frame, index) => audio.set(frame, index * FRAME));
    return audio;
  };
  const finish = () => {
    const audio = voiced >= MIN_VOICED ? audioOf() : undefined;
    utterance = undefined;
    epoch++;
    if (!audio) return;
    gate = gate.then(() => hear(audio, false)).then(({ text, ms }) => emit({ final: text, ms })).catch(fail);
  };
  const step = async (frame: Float32Array) => {
    const probability = await recognizer.vad(frame);
    const voice = probability >= (utterance ? VOICE_OFF : VOICE_ON);
    if (!utterance) {
      if (!voice) { preroll.push(frame); preroll = preroll.slice(-PREROLL); return; }
      utterance = [...preroll, frame]; preroll = []; voiced = 1; silent = 0; sincePartial = 0;
      return;
    }
    utterance.push(frame);
    sincePartial++;
    if (voice) { voiced++; silent = 0; if (voiced === MIN_VOICED) emit({ speech: true }); } else silent++;
    if (silent >= UTTERANCE_END || utterance.length >= MAX_UTTERANCE) return finish();
    if (sincePartial >= PARTIAL_EVERY && voiced >= MIN_VOICED && !partialRunning) {
      sincePartial = 0;
      partialRunning = true;
      const audio = audioOf(), mine = epoch;
      gate = gate.then(() => hear(audio, true)).then(({ text, ms }) => { if (text && mine === epoch) emit({ partial: text, ms }); }).catch(fail).finally(() => { partialRunning = false; });
    }
  };

  return {
    /** Accepts audio of any length; processing happens in order in the background. */
    feed(chunk: Float32Array) {
      const joined = new Float32Array(carry.length + chunk.length);
      joined.set(carry); joined.set(chunk, carry.length);
      let at = 0;
      for (; at + FRAME <= joined.length; at += FRAME) {
        const frame = joined.slice(at, at + FRAME);
        queue = queue.then(() => step(frame)).catch(fail);
      }
      carry = joined.slice(at);
    },
    /** Drops the utterance in progress. */
    reset() {
      carry = new Float32Array(0); utterance = undefined; preroll = []; epoch++;
      queue = queue.then(() => recognizer.resetVad());
    },
    /** Resolves once everything fed so far has been transcribed; an utterance still going is ended first. */
    async settle() {
      await queue;
      if (utterance) finish();
      await gate;
    },
  };
}
