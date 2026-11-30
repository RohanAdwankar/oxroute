# Voice audio validation

`voice.mjs` checks UI handling with simulated recognition events. It cannot establish that speech audio is recognized.

`voice-audio.mjs` feeds PCM WAV files through Chromium's virtual microphone into its native speech recognizer. It never injects transcript/result events. All application API traffic uses an isolated conversation fixture; no real conversation messages are sent. The browser may use its existing speech service for the generated fixture audio. No credentials are supplied.

Set `TEST_URL` to the candidate frontend and `VOICE_SAMPLES` to a JSON manifest. Include at least two interchangeable spoken samples with `{ "path": "/absolute/sample.wav", "text": "expected transcript" }`, a silent WAV with `kind: "silence"`, and a spoken WAV with `kind: "denied"` and no text. Use prerecorded samples or a local speech synthesizer. Set `VOICE_EVIDENCE` to a private evidence directory.

Run `node tests/voice-audio.mjs`. The harness measures microphone signal, records native recognition events, checks recognized text reaches the isolated conversation and checks native spoken-reply completion. It also checks silence and denied access cannot send a message and remain visible. Reports and screenshots are saved before a failing exit.

An exposed browser API does not guarantee access to its recognition service. Missing recognition events, service errors, text mismatches or speech playback failures leave this audio gate nonpassing. Keep this result separate from mocked event tests, rendered layout checks and physical microphone validation. Do not treat a virtual microphone pass as proof of a user's device permissions or input selection.
