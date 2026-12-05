import { pipeline, type AutomaticSpeechRecognitionPipeline } from "@huggingface/transformers";

let model: Promise<AutomaticSpeechRecognitionPipeline> | undefined;
const load = () => model ??= (async () => {
  const gpu = "gpu" in navigator && await (navigator.gpu as { requestAdapter(): Promise<unknown> }).requestAdapter();
  return gpu
    ? pipeline("automatic-speech-recognition", "onnx-community/whisper-small.en", { device: "webgpu", dtype: { encoder_model: "fp32", decoder_model_merged: "q4" } })
    : pipeline("automatic-speech-recognition", "onnx-community/whisper-base.en", { dtype: "q8" });
})() as Promise<AutomaticSpeechRecognitionPipeline>;

self.onmessage = async ({ data }: MessageEvent<Float32Array | "load">) => {
  try {
    const recognizer = await load();
    if (data === "load") return self.postMessage({ ready: true });
    const result = await recognizer(data);
    self.postMessage({ text: (Array.isArray(result) ? result[0] : result).text.trim() });
  } catch (cause) { self.postMessage({ error: cause instanceof Error ? cause.message : String(cause) }); }
};
