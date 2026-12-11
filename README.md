# AURORA / JSDR

A browser-first, modular software-defined radio analysis workbench. This repository is the clean implementation target for AURORA.

## Current foundation (0.1.0)

- Radix-2 complex FFT with coherent-gain-corrected dBFS peak levels, power spectral density in dBFS/Hz, window equivalent-noise bandwidth, and correctly scaled frequency-bin mapping.
- Rectangular and symmetric Hann windows with reported coherent gain and ENBW.
- Bounded-memory overlapping IQ frame iteration via `processIqChunks`; incomplete final frames are intentionally dropped.
- Stateful `StreamingIqProcessor` accepts arbitrary I/Q blocks, carries overlap across calls, and emits calibrated spectra with absolute sample offsets.
- Fixed-capacity ring buffering plus per-call frame quotas provides explicit backpressure: `push()` reports `acceptedSamples` and `backpressure`; the caller must retry every unaccepted suffix. Empty-block pushes can drain pending complete frames. `reset()` clears buffered overlap and restarts counters.
- Streaming frame memory is bounded by `maxBufferedSamples` plus one emitted FFT frame; no input is silently dropped. Final incomplete data remains buffered until more samples arrive or the processor is reset.
- IQ import for strict two-column CSV/text pairs, interleaved Float32 LE, Int16 LE, and unsigned 8-bit offset-binary IQ.
- Import safeguards: positive sample-rate validation, complete-pair checks, finite-value checks, an 8-million-pair default ceiling, and a 64 MiB file-size ceiling.
- DSP rejects non-finite vectors, mismatched I/Q lengths, unsupported windows, and invalid FFT lengths.
- Explicit input validation and configurable sample rate / binary format.
- Receiver adapter lifecycle contract. The included demo adapter is synthetic and clearly labelled.
- Plugin registration, enable/disable, execution isolation, and removal.
- Browser UI for IQ file import, spectrum analysis, and deterministic self-tests.
- Continuous source-selectable streaming workbench for synthetic IQ, imported complex IQ files, and authorized microphone/line audio.
- Microphone input uses browser permission and Web Audio capture, labels samples as real audio baseband (Q=0), and never misrepresents audio as complex RF IQ.
- Shared bounded streaming DSP sink, sequential IQ file blocks, explicit start/stop/reset, track/node/context cleanup, and live buffer/frame diagnostics.
- No external runtime dependencies.

## Run

Requires Node.js 20+ for tests.

```sh
npm test
npm run serve
```

Open http://localhost:8080. For browsers, serve over HTTP rather than opening index.html with file://.

## Signal and receiver limitations

This application analyzes IQ samples supplied by the user or a registered adapter. It does **not** currently tune physical RF hardware, provide an RF front end, demodulate voice, decode digital protocols, or fetch arbitrary remote SDR streams.

The legacy receiver pages are preserved as references, not represented as integrated data sources:

- https://rx-tx.info/map-sdr-points
- http://94.159.134.215:8073/#freq=14215200,mod=usb,sql=-150
- http://sm2byc.ddns.net:8073/?

Third-party receiver pages may block embedding or sample access through browser same-origin, CORS, mixed-content, and undocumented API restrictions. A real receiver adapter requires a documented API/protocol and operator authorization.

## Safety and scope

Use only signals you are legally permitted to receive and analyze. This project does not attempt to bypass encryption or access controls.

## Architecture

- `src/dsp.js`: FFT and spectrum primitives.
- `src/iq.js`: IQ parsing and validation.
- `src/receiver.js`: adapter lifecycle and synthetic demonstration source.
- `src/streaming.js`: deterministic synthetic block source and timer-free streaming session controller.
- `src/browser-input.js`: bounded shared input pipeline, sequential IQ-file block source, and browser microphone audio capture bridge.
- `src/plugins.js`: plugin lifecycle manager.
- `src/main.js`: browser application.
- `tests/core.test.js`: deterministic automated tests using Node's built-in test runner.

## Status

This is an initial engineering foundation, not a finished SDR receiver. See the repository history for verified incremental commits.
