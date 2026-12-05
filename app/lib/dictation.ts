"use client";

import { useCallback, useEffect, useRef, useState } from "react";

type Recognition = { continuous: boolean; interimResults: boolean; lang: string; onstart: () => void; onspeechend: () => void; onerror: (event: { error: string }) => void; onresult: (event: { resultIndex: number; results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }> }) => void; onend: () => void; start(): void; abort(): void };
type Constructor = new () => Recognition;

const TURN_END_MS = 2500;
const ECHO_TAIL_MS = 800;

/** Speech to text through the browser's own recognizer; finished phrases are joined and sent to `onText` once speech has been quiet for `TURN_END_MS`. Listening pauses while `hold` is true. */
export function useDictation(onText: (text: string) => void, hold = false) {
  const [listening, setListening] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const session = useRef<Recognition | null>(null);
  const enabled = useRef(false);
  const paused = useRef(hold);
  paused.current = hold;
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const sink = useRef(onText);
  sink.current = onText;
  const global = typeof window === "undefined" ? {} : (window as unknown as Record<string, Constructor | undefined>);
  const Speech = global.SpeechRecognition ?? global.webkitSpeechRecognition;

  const pending = useRef("");
  const flushTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const flush = useCallback(() => {
    clearTimeout(flushTimer.current);
    const text = pending.current;
    pending.current = "";
    if (text) sink.current(text);
  }, []);

  const stop = useCallback(() => {
    flush();
    clearTimeout(timer.current);
    const recognition = session.current;
    session.current = null;
    recognition?.abort();
  }, [flush]);
  const fail = useCallback((message: string) => {
    enabled.current = false;
    stop();
    setListening(false);
    setStatus("");
    setError(message);
  }, [stop]);
  const start = useCallback(() => {
    if (!enabled.current || paused.current || session.current || !Speech) return;
    const recognition = new Speech();
    session.current = recognition;
    let finalized = false;
    let silence = false;
    setStatus("Starting microphone…");
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.lang = document.documentElement.lang || navigator.language;
    timer.current = setTimeout(() => fail("Speech recognition did not start. Check microphone access and try again."), 10000);
    recognition.onstart = () => {
      if (session.current !== recognition) return;
      clearTimeout(timer.current);
      setStatus("Listening…");
    };
    recognition.onspeechend = () => {
      if (session.current !== recognition) return;
      clearTimeout(timer.current);
      timer.current = setTimeout(() => fail("Speech recognition did not return text. Try the microphone again."), 10000);
    };
    recognition.onerror = ({ error: code }) => {
      if (session.current !== recognition) return;
      if (code === "no-speech") { silence = true; setStatus("No speech detected. Listening…"); return; }
      const messages: Record<string, string> = {
        "not-allowed": "Microphone or speech recognition access was denied. Allow access in your browser settings, then retry.",
        "service-not-allowed": "The browser's speech recognition service is unavailable. Check speech recognition permissions, then retry.",
        "audio-capture": "No microphone audio is available. Check your input device, then retry.",
        network: "The browser could not reach its speech recognition service. Check your connection, then retry.",
      };
      fail(messages[code] ?? `Speech recognition stopped (${code}). Try the microphone again.`);
    };
    recognition.onresult = ({ resultIndex, results }) => {
      if (session.current !== recognition || paused.current) return;
      clearTimeout(timer.current);
      for (let i = resultIndex; i < results.length; i++) {
        const text = results[i][0].transcript.trim();
        if (!text) continue;
        setStatus(results[i].isFinal ? "Listening…" : text);
        if (results[i].isFinal) { finalized = true; pending.current = [pending.current, text].filter(Boolean).join(" "); }
      }
      clearTimeout(flushTimer.current);
      if (pending.current) flushTimer.current = setTimeout(flush, TURN_END_MS);
    };
    recognition.onend = () => {
      if (session.current !== recognition) return;
      session.current = null;
      clearTimeout(timer.current);
      if (!finalized && !silence) { fail("Speech recognition ended without finalized text. Check microphone and speech recognition access, then retry."); return; }
      if (enabled.current && !paused.current) timer.current = setTimeout(() => resume.current(), silence ? 1500 : 500);
    };
    try { recognition.start(); }
    catch (cause) { fail(`Speech recognition could not start: ${cause instanceof Error ? cause.message : String(cause)}`); }
  }, [Speech, fail, flush]);
  const resume = useRef(start);
  resume.current = start;
  const toggle = useCallback((on: boolean) => {
    enabled.current = on;
    setListening(on);
    setError("");
    if (on) start(); // Keep initial permission/start inside the user's gesture.
    else { stop(); setStatus(""); }
  }, [start, stop]);
  useEffect(() => {
    if (!listening) return;
    if (hold) { stop(); setStatus("Speaking…"); }
    else { const wait = setTimeout(start, ECHO_TAIL_MS); return () => clearTimeout(wait); } // Let the room's echo of the voice die out.
  }, [listening, hold, start, stop]);
  useEffect(() => () => { enabled.current = false; stop(); }, [stop]);

  return { supported: Boolean(Speech), listening, setListening: toggle, status, error };
}

/** Reads text aloud with the browser's own voice, replacing anything still being spoken. */
export function speak(text: string, onDone: () => void) {
  speechSynthesis.cancel();
  const utterance = new SpeechSynthesisUtterance(text.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[`*#>]/g, ""));
  utterance.onend = utterance.onerror = onDone;
  speechSynthesis.speak(utterance);
}
