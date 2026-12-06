# /// script
# requires-python = ">=3.12"
# dependencies = ["piper-tts", "numpy"]
# ///
"""Generates the audio used by voice-whisper.mjs: synthesized sentences, silence, room noise and speech with pauses (16 kHz mono wav)."""
import json, sys, urllib.request, wave
from pathlib import Path
import numpy as np
from piper import PiperVoice

out = Path(sys.argv[1]); out.mkdir(parents=True, exist_ok=True)
base = "https://huggingface.co/rhasspy/piper-voices/resolve/main/en/en_US/lessac/low/en_US-lessac-low"
for ext in (".onnx", ".onnx.json"):
    if not (out / f"voice{ext}").exists(): urllib.request.urlretrieve(base + ext, out / f"voice{ext}")
voice = PiperVoice.load(out / "voice.onnx")
RATE = 16000
rng = np.random.default_rng(7)

def say(text):
    audio = np.concatenate([np.frombuffer(c.audio_int16_bytes, np.int16) for c in voice.synthesize(text)]).astype(np.float32) / 32768
    return np.interp(np.arange(0, len(audio), voice.config.sample_rate / RATE), np.arange(len(audio)), audio).astype(np.float32)

def room(seconds, level=0.01):
    n = int(seconds * RATE); t = np.arange(n) / RATE
    white = rng.standard_normal(n); pink = np.cumsum(white) ; pink -= np.convolve(pink, np.ones(800) / 800, "same")
    x = pink / np.std(pink) * 0.7 + white * 0.3
    x = x / np.std(x) * level + 0.3 * level * np.sin(2 * np.pi * 60 * t) + 0.2 * level * np.sin(2 * np.pi * 120 * t)
    for at in rng.uniform(0, seconds, int(seconds / 3)):  # keyboard clicks and bumps
        i = int(at * RATE); k = min(int(0.02 * RATE), n - i); x[i:i + k] += rng.standard_normal(k) * 0.15 * np.exp(-np.arange(k) / (0.004 * RATE))
    return x.astype(np.float32)

def save(name, audio):
    with wave.open(str(out / name), "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(RATE)
        w.writeframes((np.clip(audio, -1, 1) * 32767).astype(np.int16).tobytes())

sentences = ["Please add a retry button to the settings page.", "The deploy finished but the logs show two warnings.", "Run the tests again and send me the summary."]
for i, s in enumerate(sentences): save(f"sentence{i}.wav", np.concatenate([room(0.8, 0.003), say(s), room(1.5, 0.003)]))
save("silence.wav", np.zeros(60 * RATE, np.float32))
save("room.wav", room(60))
save("pauses.wav", np.concatenate([room(3), say(sentences[0]), room(6), say(sentences[1]), room(8), say(sentences[2]), room(6)]))
save("long.wav", np.concatenate([room(3), say(" ".join(sentences)), room(8)]))
(out / "manifest.json").write_text(json.dumps({"sentences": sentences}))
