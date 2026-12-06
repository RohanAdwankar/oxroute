import { createListener, type Heard } from "./speech";
import { loadRecognizer } from "./whisper";

const recognizer = loadRecognizer();
const listener = recognizer.then(loaded => createListener(loaded, heard => self.postMessage(heard satisfies Heard)));
recognizer.then(({ device, model }) => self.postMessage({ ready: true, device, model }), cause => self.postMessage({ error: cause instanceof Error ? cause.message : String(cause) } satisfies Heard));

self.onmessage = async ({ data }: MessageEvent<Float32Array | "reset">) => {
  const ready = await listener.catch(() => undefined);
  if (data === "reset") ready?.reset();
  else ready?.feed(data);
};
