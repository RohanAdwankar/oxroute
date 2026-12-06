"use client";

import { useCallback, useEffect, useRef, useState } from "react";

const TURN_END_MS = 2500;
const RATE = 16000;
const CAPTURE = `registerProcessor("capture", class extends AudioWorkletProcessor { process(inputs) { if (inputs[0][0]) this.port.postMessage(inputs[0][0].slice()); return true; } });`;

/** Speech to text through Whisper running in the browser. A worker finds the spoken parts of the microphone stream; `onLive` receives the text heard so far, partial while someone is still speaking, and the phrases are joined and sent to `onText` once speech has been quiet for `TURN_END_MS`. Listening pauses while `hold` is true. */
export function useDictation(onText: (text: string) => void, hold = false, onLive: (text: string) => void = () => {}) {
  const [listening, setListening] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const enabled = useRef(false);
  const paused = useRef(hold);
  paused.current = hold;
  const sink = useRef(onText);
  sink.current = onText;
  const live = useRef(onLive);
  live.current = onLive;
  const capture = useRef<{ stream: MediaStream; context: AudioContext } | null>(null);
  const worker = useRef<Worker | null>(null);
  const pending = useRef("");
  const flushTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const supported = typeof window !== "undefined" && Boolean(navigator.mediaDevices && window.AudioContext);

  const flush = useCallback(() => {
    clearTimeout(flushTimer.current);
    const text = pending.current;
    pending.current = "";
    live.current("");
    if (text) sink.current(text);
  }, []);
  const stop = useCallback(() => {
    flush();
    const current = capture.current;
    capture.current = null;
    worker.current?.postMessage("reset");
    current?.stream.getTracks().forEach(track => track.stop());
    void current?.context.close();
  }, [flush]);
  const fail = useCallback((message: string) => {
    enabled.current = false;
    stop();
    setListening(false);
    setStatus("");
    setError(message);
  }, [stop]);
  const transcriber = useCallback(() => {
    if (worker.current) return worker.current;
    const next = new Worker(new URL("./whisper.worker.ts", import.meta.url), { type: "module" });
    next.onmessage = ({ data }: MessageEvent<{ ready?: boolean; speech?: boolean; partial?: string; final?: string; error?: string }>) => {
      if (data.error) return fail(`Speech recognition failed: ${data.error}`);
      if (data.ready) return setStatus(capture.current ? "Listening…" : "");
      if (!capture.current) return;
      clearTimeout(flushTimer.current);
      if (data.partial !== undefined) live.current([pending.current, data.partial].filter(Boolean).join(" "));
      if (data.final !== undefined) {
        pending.current = [pending.current, data.final].filter(Boolean).join(" ");
        live.current(pending.current);
      }
      if (data.final !== undefined && pending.current) flushTimer.current = setTimeout(flush, TURN_END_MS);
    };
    return worker.current = next;
  }, [fail, flush]);
  const start = useCallback(async () => {
    if (!enabled.current || paused.current || capture.current || !supported) return;
    setStatus("Loading speech model…");
    try {
      const model = transcriber();
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
      const context = new AudioContext({ sampleRate: RATE });
      const url = URL.createObjectURL(new Blob([CAPTURE], { type: "text/javascript" }));
      await context.audioWorklet.addModule(url);
      URL.revokeObjectURL(url);
      if (!enabled.current || paused.current) { stream.getTracks().forEach(track => track.stop()); void context.close(); return; }
      capture.current = { stream, context };
      const node = new AudioWorkletNode(context, "capture");
      context.createMediaStreamSource(stream).connect(node);
      node.port.onmessage = ({ data }: MessageEvent<Float32Array>) => model.postMessage(data, [data.buffer]);
      setStatus("Listening…");
    } catch (cause) {
      fail(cause instanceof DOMException && cause.name === "NotAllowedError" ? "Microphone access was denied. Allow access in your browser settings, then retry." : `Speech recognition could not start: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  }, [supported, transcriber, fail]);
  const toggle = useCallback((on: boolean) => {
    enabled.current = on;
    setListening(on);
    setError("");
    if (on) void start(); // Keep initial permission/start inside the user's gesture.
    else { stop(); setStatus(""); }
  }, [start, stop]);
  useEffect(() => {
    if (!listening) return;
    if (hold) { stop(); setStatus("Speaking…"); }
    else void start();
  }, [listening, hold, start, stop]);
  useEffect(() => () => { enabled.current = false; stop(); worker.current?.terminate(); }, [stop]);

  return { supported, listening, setListening: toggle, status, error };
}

/** Reads text aloud with the browser's own voice, replacing anything still being spoken. */
export function speak(text: string, onDone: () => void) {
  speechSynthesis.cancel();
  const utterance = new SpeechSynthesisUtterance(text.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[`*#>]/g, ""));
  utterance.onend = utterance.onerror = onDone;
  speechSynthesis.speak(utterance);
}
