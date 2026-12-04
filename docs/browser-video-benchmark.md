# Browser Video Benchmark

## Transport Decision

Retain streamed JPEG for the browser viewer. The tested software H.264 candidate saves about 20–22% of moving-page payload but adds approximately 7–10 ms to median post-capture presentation readiness and about 0.64–0.67 CPU-seconds of encoder work per three-second sample. The static initial H.264 frame is larger and slower in this configuration. H.264 remains a measured candidate; no encoder dependency or codec-selection control is added to the product.

## Measurement Method

Measured 2026-12-04 with Chromium 158.0.8127.36 in a shared AMD EPYC-Genoa environment with 12 logical CPUs. Initial load averages were 4.54, 5.13, 6.45. Three trials each capture static, scrolling-text and animated-page workloads at 1280 × 800 for three seconds. Moving fixtures target 30 updates/second.

Each codec receives identical frames captured by Chromium as JPEG at quality 75, replayed at their original capture cadence. The JPEG path forwards those bytes. The H.264 candidate decodes JPEG then uses software libx264 through pinned PyAV 19.0.2, one thread, ultrafast preset, zero-latency tuning, baseline profile, CRF 23 and a 30-frame keyframe interval. Frame and bitstream metadata retain the JPEG full color range.

Both paths use a local WebSocket, one outstanding image and a latest-pending buffer. The viewer decodes to the same canvas and acknowledges on the next animation frame after drawing. Latency starts when a recorded source JPEG becomes available; it includes candidate encoding, transport, decoding, presentation scheduling and pending-frame delay. It excludes the separately recorded common Chromium capture latency. This measures presentation readiness, not physical display latency.

CPU columns count active replay seconds across Chromium viewer processes, the Node relay and the optional Python encoder. Shared source capture CPU is recorded separately in the raw results and is excluded from replay totals. Codec setup occurs before replay, while first-frame decoding costs remain included.

## Measured Results

Values are medians across three trials; latency columns are medians of each trial's percentiles. Mbps uses payload bits divided by the three-second interval. CPU-seconds are consumed CPU time, not elapsed time.

| Workload | Codec | Mbps | p50 ms | p95 ms | Replay CPU s | Encoder CPU s |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| static | JPEG | 0.31 | 9.3 | 9.3 | 0.06 | 0.00 |
| static | H.264 | 0.44 | 43.8 | 43.8 | 0.06 | 0.02 |
| scroll | JPEG | 32.08 | 9.0 | 23.0 | 1.52 | 0.00 |
| scroll | H.264 | 25.50 | 15.8 | 24.0 | 2.19 | 0.67 |
| animation | JPEG | 29.13 | 7.7 | 21.6 | 1.57 | 0.00 |
| animation | H.264 | 22.75 | 17.3 | 22.6 | 2.14 | 0.64 |

The static workload sends one frame per trial, so its latency has one sample and its bandwidth is an average over three seconds; idle streaming does not repeatedly send the image. JPEG delivered all moving-workload source frames in the recorded final trials. H.264 dropped one scrolling frame and one animation frame across the three trials through the latest-pending policy. Exact frame counts, common capture timings, individual CPU components and per-trial values are in [raw results](browser-video-results.json).

## Quality Checks

The final flat-field check preserved the reference background RGB 248, 248, 248 for both codecs. Final-frame H.264 PSNR against the decoded JPEG reference was 47.7 dB for the static scene, 37.4 dB for scrolling and 37.7 dB for animation. Private screenshot inspection confirmed legible text and consistent grayscale after correcting the candidate's range metadata. These are reference comparisons, not claims of equal perceptual quality or lossless encoding.

## Reproduce Results

Use the installed browser or set TEST_BROWSER_EXECUTABLE to the browser executable. The fixture requires Node dependencies and UV; UV resolves the pinned benchmark-only PyAV package. The benchmark adds no product CLI commands or runtime dependencies.

```sh
BENCH_RUNS=3 SCREENSHOT_DIR=/tmp/browser-video-qa node tests/browser-video-benchmark.mjs > /tmp/browser-video-results.json
```

## Measurement Limits

This isolates the frame pipeline with a canvas receiver rather than the full React pane. It uses local transport without WAN delay, TLS, loss or bandwidth shaping. No hardware H.264 encoder or alternative rate-control configuration was measured. The source capture is already JPEG, so this candidate includes a transcode; a direct GPU capture/encode pipeline would need its own comparison. Scheduling on the shared host affects the observations. The small static sample does not establish a latency distribution, and these settings are not normalized to equal perceptual quality.
