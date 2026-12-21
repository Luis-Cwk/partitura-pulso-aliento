# Partitura de pulso y aliento · Petra (2026)

A live biofeedback artwork for the **Presage SmartSpectra SDK Challenge: Round Two** on DEV.

Breathing and pulse are read from the webcam with the SmartSpectra SDK. The signals
draw an ink score that exists only while you are in front of it:

- concentric rings that expand and contract with the chest breathing waveform, with
  lagged echoes;
- a center dot that throbs with the relative arterial pressure pulse waveform;
- a 30-second scrolling score at the bottom with the two live waveforms;
- live readouts: breathing rate (breaths/min) and pulse rate (beats/min);
- the camera preview rendered as ASCII (5 glyphs by intensity, `. + x # @`, and a
  per-frame auto-contrast), echoed from the piece's Supervision ASCII effect.

The optional sound (off by default) is a four-layer Tim Hecker style stack inspired
by the TRANSFORMER project: sub-drone, sine cluster pad, pink-noise bed and granular
shimmer, through tanh saturation, a breathing-driven lowpass and a 4 s mono reverb. Every
time it is switched on it draws a new random signature (fundamentals, ratios, LFO
rates, cutoff, density), so no two sessions sound the same. Breathing and pulse open
the filter, move the cluster, raise the noise bed and trigger shimmer on breath
crests.

White and black, Space Grotesk, single window. Spanish interface; this README and the
DEV submission post are in English.

## Demo

- Demo video (1:36, MP4, 22 MB): https://dev-to-input-v0.s3.amazonaws.com/video-upload__95e9fb71c09310bacbf39c175c961560
- DEV submission post: https://dev.to/petrasynthetic/partitura-de-pulso-y-aliento-a-breathing-and-pulse-score-drawn-live-with-the-smartspectra-sdk-4ioi

## Built with SmartSpectra SDK

- `@smartspectra/node-sdk` 3.5.0, Electron 43.8.1.
- Renderer: `SmartSpectraSDK` from `@smartspectra/node-sdk/renderer`; main process:
  `bindSmartSpectraIpc` from `@smartspectra/node-sdk/main`; preload bridge loaded from
  `@smartspectra/node-sdk/preload`.
- Requested metrics: breathing bundle (`CHEST_BREATHING`, `ABDOMEN_BREATHING`,
  `BREATHING_RATE`) and cardio bundle (`PULSE_RATE`, `ARTERIAL_PRESSURE_TRACE`, `HRV`).
  No face metrics are requested.
- Decoding: `decodeMetrics` from `@smartspectra/node-sdk/messages`.
- Each `metrics` event carries a windowed slice; the renderer appends it to in-memory
  arrays (45 s retention, 30 s visible) that drive the drawing and readouts.

## Consent and data handling

- **Consent gate first.** The app opens on a dialog that explains camera use, data
  handling, and limits. The SDK and the camera only start after the user clicks
  **Empezar** (Start).
- **Camera only, local page only.** The Electron main process grants `media` permission
  only to the bundled `file://` page and only when the request is video-only. The OS
  camera indicator stays on while measuring. No microphone, no audio capture.
- **On-device processing, no recording.** Video frames are processed on this machine
  and are never recorded or uploaded.
- **No storage.** Nothing is written to disk: no video, no numbers, no drawing. All
  data lives in memory for the session. **Detener** (Stop) stops the SDK, releases the
  camera and clears the drawing and buffers; closing the window does the same.
- **Minimum data.** Face metrics (landmarks, blinking, talking, expressions) are not
  requested. Only breathing and cardio bundles are used, and only their waveforms and
  rates are drawn.
- **Telemetry disabled.** The SDK is created with `enableTelemetry: false`, so it sends
  no session summaries or device-readiness reports. The SDK still authenticates online
  with the app's SmartSpectra API key; the key is read from `config.local.json` (or the
  `SMARTSPECTRA_API_KEY` environment variable) and is never logged or shown in the UI.
- **Not a medical device.** The piece is an artwork. Readings are informational for
  general wellness only and are not intended to diagnose, treat, cure, or prevent any
  condition, nor for medical decision-making. Same limitation stated by the SDK docs.
- **Optional sound, off by default.** It uses only the breathing and pulse envelopes
  already computed on-device; the ASCII preview is computed locally from the camera
  frames on the same machine and is not stored either.

## Requirements and setup

Tested on Windows x64. Node.js 20+ (22 used here), npm, a webcam, and a SmartSpectra
API key from <https://physiology.presagetech.com>.

```bash
npm install
# create config.local.json (gitignored):
# { "apiKey": "YOUR_SMARTSPECTRA_API_KEY" }
# or set the SMARTSPECTRA_API_KEY environment variable
npm start
```

`npm start` builds the renderer bundle with esbuild and launches Electron.

### Using the piece

1. Read the consent dialog and click **Empezar**; allow camera access if the OS asks.
2. Sit facing the camera with your face and upper chest visible in the small preview.
   More light and less motion help. On-screen hints (Spanish) tell you how to adjust.
3. The status line moves from *Calibrando* to *En escucha* (**Running**); first
   readings take a few seconds to stabilize.
4. **Detener** ends the session, releases the camera and clears the drawing. **Sonido**
   toggles the optional drone.

## Code map

| File | Role |
| --- | --- |
| `main.js` | Electron main process: window, camera-only permission handler, API-key IPC, SmartSpectra main binding. |
| `preload.js` | Loads the SmartSpectra preload bridge and exposes only `getConfig()`. |
| `index.html`, `styles.css` | Single-window UI and consent dialog. |
| `src/renderer.js` | Renderer SmartSpectra SDK, metric decoding, in-memory waveform buffers, canvas drawing, ASCII camera preview, Hecker-style audio stack, HUD. |
| `dist/renderer.bundle.js` | esbuild bundle produced by `npm run build`. |

## Limits

- One person, one webcam, one session. The SDK needs the face and upper chest visible.
- Live values are smoothed and normalized over a rolling 8 s window so the drawing
  reads as breath and pulse rather than as raw numeric noise; readouts are rounded.
- If the signal is lost the readouts show `—` and the status line says it is searching.

## Third-party credits

- SmartSpectra SDK © Presage Technologies, Inc. (proprietary; see its license in
  `node_modules/@smartspectra/node-sdk/LICENSE`).
- Space Grotesk, Florian Karsten (SIL Open Font License 1.1), subset bundled in
  `assets/`.

## Author

Petra (Luis Betancourt Nuñez), Ciudad de México, 2026.
Built for the Presage SmartSpectra SDK Challenge: Round Two on DEV (tag
`#presagechallenge`).
