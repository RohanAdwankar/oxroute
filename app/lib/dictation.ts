"use client";

import { useCallback, useEffect, useRef, useState } from "react";

const TURN_END_MS = 2500;
const UTTERANCE_END_MS = 700;
const MAX_UTTERANCE_S = 25;
const SPEECH_RMS = 0.015;
const RATE = 16000;
const CAPTURE = `registerProcessor("capture", class extends AudioWorkletProcessor { process(inputs) { if (inputs[0][0]) this.port.postMessage(inputs[0][0].slice()); return true; } });`;

/** Speech to text through Whisper running in the browser; utterances are transcribed as they end and the phrases are joined and sent to `onText` once speech has been quiet for `TURN_END_MS`. Listening pauses while `hold` is true. */
export function useDictation(onText: (text: string) => void, hold = false) {
  const [listening, setListening] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const enabled = useRef(false);
  const paused = useRef(hold);
  paused.current = hold;
  const sink = useRef(onText);
  sink.current = onText;
  const capture = useRef<{ stream: MediaStream; context: AudioContext } | null>(null);
  const worker = useRef<Worker | null>(null);
  const pending = useRef("");
  const flushTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const inflight = useRef(0);
  const supported = typeof window !== "undefined" && Boolean(navigator.mediaDevices && window.AudioContext);

  const flush = useCallback(() => {
    clearTimeout(flushTimer.current);
    const text = pending.current;
    pending.current = "";
    if (text) sink.current(text);
  }, []);
  const stop = useCallback(() => {
    flush();
    const current = capture.current;
    capture.current = null;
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
    next.onmessage = ({ data }: MessageEvent<{ ready?: boolean; text?: string; error?: string }>) => {
      if (data.error) return fail(`Speech recognition failed: ${data.error}`);
      if (data.ready) return setStatus(capture.current ? "Listening…" : "");
      inflight.current--;
      if (data.text) pending.current = [pending.current, data.text].filter(Boolean).join(" ");
      if (!inflight.current && capture.current) setStatus("Listening…");
      clearTimeout(flushTimer.current);
      if (pending.current) flushTimer.current = setTimeout(flush, TURN_END_MS);
    };
    next.postMessage("load");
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
      let chunks: Float32Array[] = [];
      let samples = 0;
      let quiet = 0;
      let speaking = false;
      const finish = () => {
        const audio = new Float32Array(samples);
        chunks.reduce((at, chunk) => (audio.set(chunk, at), at + chunk.length), 0);
        const voiced = speaking && samples > RATE * 0.3;
        chunks = []; samples = 0; quiet = 0; speaking = false;
        if (!voiced) return;
        inflight.current++;
        setStatus("Transcribing…");
        model.postMessage(audio, [audio.buffer]);
      };
      node.port.onmessage = ({ data }: MessageEvent<Float32Array>) => {
        const loud = Math.sqrt(data.reduce((sum, x) => sum + x * x, 0) / data.length) > SPEECH_RMS;
        if (loud) { speaking = true; quiet = 0; clearTimeout(flushTimer.current); } else quiet += data.length;
        if (!speaking && samples > RATE * 0.3) { samples -= chunks.shift()!.length; }
        chunks.push(data); samples += data.length;
        if (speaking && (quiet > RATE * UTTERANCE_END_MS / 1000 || samples > RATE * MAX_UTTERANCE_S)) finish();
      };
      setStatus(inflight.current ? "Transcribing…" : "Listening…");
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
