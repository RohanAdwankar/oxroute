import { AutoModel, LogitsProcessor, LogitsProcessorList, pipeline, Tensor } from "@huggingface/transformers";
import type { Recognizer } from "./speech";

/** Chosen-token log probability of every greedy decoding step; the text itself is untouched. */
class TokenConfidence extends LogitsProcessor {
  logprobs: number[] = [];
  _call(ids: bigint[][], logits: Tensor) {
    const data = logits.data as Float32Array, vocab = data.length / ids.length;
    for (let row = 0; row < ids.length; row++) {
      const scores = data.subarray(row * vocab, (row + 1) * vocab);
      const top = scores.reduce((a, b) => Math.max(a, b));
      this.logprobs.push(-Math.log(scores.reduce((sum, x) => sum + Math.exp(x - top), 0)));
    }
    return logits;
  }
}

/** Silero voice activity detection plus Whisper: small on WebGPU, otherwise base on WASM with tiny drafting the partial transcripts because WASM base takes seconds per call. `device` and `model` say which was loaded. */
export async function loadRecognizer(): Promise<Recognizer & { device: "webgpu" | "wasm"; model: string }> {
  const gpu = typeof navigator !== "undefined" && "gpu" in navigator && await (navigator.gpu as { requestAdapter(): Promise<unknown> }).requestAdapter();
  const model = gpu ? "onnx-community/whisper-small.en" : "onnx-community/whisper-base.en";
  const [whisper, silero, drafter] = await Promise.all([
    gpu
      ? pipeline("automatic-speech-recognition", model, { device: "webgpu", dtype: { encoder_model: "fp32", decoder_model_merged: "q4" } })
      : pipeline("automatic-speech-recognition", model, { dtype: "q8" }),
    AutoModel.from_pretrained("onnx-community/silero-vad", { config: { model_type: "custom" } as never, dtype: "fp32" }),
    gpu ? undefined : pipeline("automatic-speech-recognition", "onnx-community/whisper-tiny.en", { dtype: "q8" }),
  ]);
  const sr = new Tensor("int64", [BigInt(16000)], []);
  const fresh = () => new Tensor("float32", new Float32Array(256), [2, 1, 128]);
  let state = fresh();
  return {
    device: gpu ? "webgpu" : "wasm",
    model,
    async vad(frame) {
      const out = await silero({ input: new Tensor("float32", frame, [1, frame.length]), sr, state });
      state = out.stateN;
      return out.output.data[0] as number;
    },
    resetVad: () => { state = fresh(); },
    async transcribe(audio, draft) {
      const confidence = new TokenConfidence();
      const processors = new LogitsProcessorList();
      processors.push(confidence);
      const result = await (draft && drafter || whisper)(audio, { logits_processor: processors });
      const { text } = Array.isArray(result) ? result[0] : result;
      return { text, logprob: confidence.logprobs.length ? confidence.logprobs.reduce((a, b) => a + b) / confidence.logprobs.length : 0 };
    },
  };
}
