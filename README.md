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
- Microphone input uses browser permission and an AudioWorklet capture processor; samples remain explicitly labelled real audio baseband (Q=0), never complex RF IQ.
- A fixed-capacity worklet ring rejects new samples rather than overwriting unread samples and reports cumulative dropped-sample counts. The UI surfaces overrun counts instead of silently claiming lossless capture.
- An optional module Worker runs calibrated streaming FFT processing through a bounded, ordered message queue. Queue depth, worker processing time, round-trip latency, and dropped samples are exposed. A synchronous main-thread DSP fallback is used when Worker support or startup is unavailable.
- Explicit start/stop/reset, permission cancellation, track/node/port/worker/context cleanup, and live buffer/frame diagnostics.
- No external runtime dependencies.

## Run

Requires Node.js 20+ for tests.

```sh
npm test
npm run serve
```

Open http://localhost:8080. For browsers, serve over HTTP rather than opening index.html with file://.

## Universal signal model and decoder framework

- `src/signal-model.js`: versioned `aurora.signal/1.0` representation with validated complex samples, sample rate, optional RF center frequency, source, timestamp, and metadata.
- `src/modulation.js`: ranked modulation hypotheses with explicit confidence and supporting signal features. This is heuristic screening, not guaranteed classification or protocol identification.
- `src/decoder-registry.js`: semantic-versioned decoder API (`1.x`), modulation declarations, enable/disable, capability discovery, execution accounting, and isolated corrupt-result reporting.
- `src/builtin-decoders.js`: discoverable baseline decoder registry.
- `src/demodulators.js`: working AM envelope, FM quadrature discriminator, configurable SSB/CW product detectors, non-coherent 2-FSK slicer, coherent BPSK/QPSK slicers, and configured single-symbol OFDM FFT demapper.
- Decoder outcomes distinguish `decoded`, `unsupported`, `encrypted`, `corrupt`, and `insufficient-data`. An encrypted marker is honored when explicitly supplied in signal metadata; encryption is not inferred from a modulation guess.
- The browser UI can inspect a loaded IQ capture, show ranked modulation hypotheses and registered capabilities, and invoke a matching baseline decoder.

### Universal decoding roadmap

| Stage | Signal families | Required engineering |
|---|---|---|
| 1 · Analog baseline | AM, FM, SSB, CW | Filtering, carrier/BFO control, squelch, audio-rate conversion, tuning and audio validation |
| 2 · Digital symbols | 2/4-FSK, BPSK, QPSK, 8PSK | Timing recovery, carrier recovery, soft decisions, symbol mapping, framing |
| 3 · Multicarrier | OFDM | Preamble detection, timing/frequency synchronization, channel estimation, equalization, pilot tracking, FEC |
| 4 · Protocol families | Broadcast, telemetry, packet radio | Protocol-specific framing, CRC, interleaving, FEC, validated parsers |
| 5 · Media/data | Digital voice, image, facsimile | Codec implementations, image reconstruction, robust metadata and file validation |
| 6 · Specialized sources | Satellite and wideband signals | Doppler correction, ephemeris/source integration, channelization, documented receiver adapters |
| 7 · Expansion | New and proprietary-but-authorized formats | Versioned decoder plugins, test vectors, capability manifests and reproducible conformance tests |

**Implemented is not the same as production-complete:** current BPSK/QPSK and FSK modules are symbol slicers that require externally supplied timing/carrier assumptions. The OFDM module demaps one configured FFT symbol and does not implement synchronization, equalization or FEC. SSB/CW product detectors require operator-supplied oscillator settings. No full digital voice, image, broadcast, satellite or telemetry protocol stacks are included yet.

Decoder plugins execute in-process; the registry validates API compatibility and result shape but is not a security sandbox. Only decode signals you are legally authorized to receive and analyze. No encryption bypass or private-communications interception is implemented.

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
- `src/browser-input.js`: bounded shared input pipeline, sequential IQ-file block source, and AudioWorklet microphone bridge.
- `src/audio-ring.js` and `src/audio-capture-worklet.js`: bounded capture ring and AudioWorklet processor.
- `src/worker-dsp-bridge.js` and `src/dsp-worker.js`: bounded ordered Worker queue and worker-side calibrated DSP.
- `src/plugins.js`: plugin lifecycle manager.
- `src/main.js`: browser application.
- `tests/core.test.js` and `tests/browser-input.test.js`: deterministic DSP, input lifecycle, overflow, worker queue, ordering, and reset tests using Node's built-in test runner.

## Status

This is an initial engineering foundation, not a finished SDR receiver. See the repository history for verified incremental commits.
