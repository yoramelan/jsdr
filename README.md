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


## Universal Adaptive Signal Engine (UASE)

The UASE implements a staged, evidence-first signal-identification pipeline informed by the ITU-R SM.1600 methodology. The current in-force edition is **ITU-R SM.1600-3 (2017)**; the older SM.1600-1 is superseded. The recommendation orders identification from external emission characteristics, through internal modulation/waveform characteristics, to known-waveform correlation and confirmation by demodulation/decoding. It specifically describes cyclic autocorrelation (CAF) and spectral correlation (SCF) as useful features for identifying weak and unknown digital emissions.

- `src/uase.js`:
  - Welch-style Hann-windowed averaged periodogram with arbitrary capture length and overlapping frames.
  - Robust median noise-floor estimation and thresholded emission grouping, reporting relative/absolute center frequency, occupied-bin bandwidth, peak/mean power, SNR and a bounded detection score.
  - Cyclic autocorrelation estimates at a requested cycle frequency and lag, for both envelope-power and complex-IQ components.
  - Finite-record spectral-correlation slices computed by Fourier-transforming cyclic autocorrelation over symmetric lags.
  - Mean phase-increment carrier-offset estimation with phase-coherence quality metric.
  - Envelope-cycle frequency candidate estimation for symbol-clock clues; it explicitly does not claim a symbol clock for constant-envelope formats.
  - Synchronization assessment with lock withheld for noise-only and multi-emission captures.
  - A staged `analyzeSignal()` orchestrator that gates modulation hypotheses and decoder-registry selection on emission detection, confidence threshold and a single isolated emission.
- Live streaming FFT frames use the same spectrum detector in the browser UI. Imported IQ captures additionally run modulation, cyclic, carrier, timing and decoder-selection analysis.
- Modulation labels remain hypotheses. Multiple detected emissions are not automatically decoded as one composite signal; isolate/channelize the desired emission first. No demodulation or protocol decode is claimed by detection or cyclostationary evidence alone.
- `tests/uase.test.js` and `tests/channelizer.test.js` supplies deterministic known-vector tests for Welch spectra, frequency offsets, separated overlapping emissions, weak emissions in additive noise, noise-only rejection, cyclic autocorrelation, spectral correlation, carrier coherence, envelope-cycle estimation, decoder gating and short/invalid captures.

### UASE processing sequence

1. **Acquire and validate complex IQ** with known sample rate and source provenance.
2. **Estimate spectrum and noise floor** using overlapped, windowed periodograms.
3. **Detect and group emissions** using robust noise-relative thresholds; report multiple candidates rather than merging all energy into one assumed signal.
4. **Estimate external parameters**: carrier offset, center frequency (when known), bandwidth and SNR.
5. **Inspect internal periodic structure** with cyclic autocorrelation and spectral-correlation slices at candidate cycle frequencies.
6. **Estimate synchronization clues**: mean phase increment, carrier coherence and envelope-cycle candidates.
7. **Rank modulation hypotheses** and expose evidence/confidence. No signal detection means modulation is reported as unknown.
8. **Select a decoder capability only when** one emission is isolated, modulation confidence exceeds the configured threshold and a compatible decoder is installed.
9. **Validate actual decoding** independently using framing, CRC/FEC or protocol-specific integrity checks before claiming recovered content.

**Important limitations:** this implementation is a CPU reference foundation, not a full wideband channelizer or production spectrum-monitoring receiver. The current SCF routine computes a finite-record cyclic-autocorrelation Fourier slice; it is not a full optimized two-dimensional FFT spectral-correlation surface. Emission grouping is threshold/bin based and can merge adjacent or strongly overlapping signals. Envelope-cycle estimation works only when periodic structure is visible in the amplitude/power envelope; it is not a universal symbol-timing recovery loop. Carrier offset from mean phase increment is meaningful only for a sufficiently dominant, approximately single-component capture. The tracker now provides narrowband, frequency-selective separation for resolvable simultaneous emissions. Blind source separation, same-frequency multiuser separation, blind timing/carrier recovery, full CAF/SCF surfaces and robust soft-demodulation remain future engineering tasks.

The method is grounded in ITU-R SM.1600-3, not an assertion that the Recommendation itself specifies this implementation's code or parameters. See [ITU-R SM.1600-3](https://www.itu.int/rec/R-REC-SM.1600-3-201709-I).


## Polyphase FFT channelizer and independent channel analysis

- `src/channelizer.js` implements a bounded-memory, critically sampled complex-IQ polyphase FFT analysis filter bank. A windowed-sinc low-pass prototype is split into (M) polyphase branches; each (M)-sample input interval updates the branch FIRs and an (M)-point FFT produces one complex sample at (F_s/M) for each selected channel.
- `PolyphaseChannelizer.push(i,q)` accepts arbitrary block lengths, retains FIR history and decimation phase across calls, caps output frames per call, and returns the exact accepted prefix plus `backpressure`. Callers retry the unaccepted suffix. The fixed prototype history and bounded per-call output arrays prevent input-sized internal queues. `reset()` clears history, phase and counters.
- Channel indices map to equally spaced RF bins over the complex sample-rate span. `selectChannelCandidates()` maps UASE emission detections to their nearest channel center, retains residual frequency offset and ranks duplicate channel assignments by SNR.
- `FrequencyCorrector` is a phase-continuous complex NCO that mixes a measured residual offset to baseband.
- `designRootRaisedCosine()` and `ComplexMatchedFilter` provide a normalized RRC FIR and stateful complex filtering across arbitrary blocks.
- `GardnerTimingRecovery` implements a fractional-delay Gardner timing-error loop with bounded ring buffering, linear interpolation, loop-rate correction, explicit accepted-sample counts and backpressure. It requires more than two input samples per symbol.
- `analyzeChannelizedCapture()` is the batch reference workflow: detect emissions, select channel bins, channelize, estimate/correct residual carrier offset, optionally apply RRC filtering and timing recovery when a symbol rate is supplied or confidently estimated for PSK, and run UASE/decoder-registry capability selection independently on each channel. Decoder selection remains a hypothesis/capability decision, not a claim that protocol data was recovered.
- The browser adds a **Channelize IQ** action for loaded captures and runs the same PFB in parallel with synthetic and imported-IQ streaming. Streaming status reports selected channel indices, channel output rate and processed channel samples. Microphone audio remains explicitly excluded from RF channelization because it is real audio baseband with Q=0.

### Channelizer limits

This is a CPU reference implementation of a critically sampled (M)-channel bank. Each channel has nominal output rate (F_s/M), and the prototype's finite transition band means edge-of-channel signals can leak into adjacent channels. The PFB itself does not split emissions that occupy one channel; the persistent tracker adds independent frequency-selective FIR branches for sufficiently separated narrowband peaks. Overlapping occupied spectra, co-channel signals at the same frequency and emissions closer than the branch transition width are not reliably separated. Channel selection uses nearest-bin mapping; it is not an arbitrary-bandwidth tuner. The carrier estimator is a mean phase-increment estimate and can be biased by modulation or multiple signals. Gardner timing recovery requires a useful samples-per-symbol estimate and a suitable pulse shape; automatic RRC filtering is only enabled when the evidence supports a PSK timing candidate. It is not a universal symbol synchronizer. A documented AX.25 UI frame parser and CRC-16/X-25 verification are now provided for externally demodulated bits; no AFSK/NRZI demodulator, FEC decoder or encryption bypass is included.

The PFB structure follows the standard analysis-bank decomposition: split a prototype low-pass FIR into polyphase components and combine their outputs with an FFT; channel outputs are decimated by the channel count. See [MathWorks' polyphase channelizer derivation](https://www.mathworks.com/help/dsp/ref/channelizer.html) and [GNU Radio's polyphase channelizer overview](https://wiki.gnuradio.org/index.php?title=Polyphase_Channelizer).

## Signal and receiver limitations

This application analyzes IQ samples supplied by the user or a registered adapter. It does **not** currently tune physical RF hardware, provide an RF front end, demodulate voice, decode digital protocols, or fetch arbitrary remote SDR streams.

The legacy receiver pages are preserved as references, not represented as integrated data sources:

- https://rx-tx.info/map-sdr-points
- http://94.159.134.215:8073/#freq=14215200,mod=usb,sql=-150
- http://sm2byc.ddns.net:8073/?

Third-party receiver pages may block embedding or sample access through browser same-origin, CORS, mixed-content, and undocumented API restrictions. A real receiver adapter requires a documented API/protocol and operator authorization.


## Persistent multi-channel tracking and frame integrity

- `src/channel-tracker.js` adds a fixed-capacity complex-IQ ring per PFB channel, rolling UASE windows, bounded confidence histories, stable track identifiers, acquisition/tracking/loss/reacquisition states, and per-channel decoder-registry assessment.
- Each channel retains its own phase-continuous NCO, carrier-correction estimate, matched-filter history, optional Gardner timing loop and synchronization holdover state. NCO frequency changes do not reset phase.
- Adjacent-bin handoff can retain the track ID, timing/synchronization state and NCO phase when the estimated absolute RF centers agree. The handoff only transfers the correction oscillator state; it does not claim that arbitrary PFB branches have identical carrier phase or that an RF signal is decoded.
- The rolling analyzer has fixed-size per-channel windows, fixed-length confidence history, and a configurable maximum track count. Reset clears histories, track state, oscillator phase and timing loops.
- `PersistentChannelAnalyzer.configureTiming(channelIndex, symbolRateHz)` enables persistent RRC matched filtering and Gardner timing recovery when a symbol-rate estimate is supplied or validated. Automatic UASE envelope-period estimates remain hypotheses: constant-envelope PSK/FSK may require an externally established symbol rate.
- `GardnerTimingRecovery` now has a smoothed normalized timing-error detector, configurable clock-deviation bounds, persistent proportional/integral loop state, clock-offset telemetry and deterministic split-block validation using pulse-shaped BPSK/QPSK and noisy carrier-offset CPFSK vectors.
- `src/frame-integrity.js` implements CRC-16/CCITT-FALSE and CRC-32/IEEE and compares received frame bytes with an independently supplied expected checksum. Missing checksums return `unverified`; CRC failure returns `failed`. Forward-error correction is explicitly `unsupported` until an actual FEC decoder is implemented. These helpers do not infer a frame format or decode a protocol.
- The browser shows persistent live channel tracks, confidence history summaries, loss/reacquisition and synchronization state while complex IQ streams. The existing batch **Channelize IQ** action remains separate.

### Tracking and synchronization limits

The critically sampled PFB still has finite transition bands; emissions that occupy the same channel or straddle a channel edge may not be cleanly separable. Adjacent-bin association uses estimated center-frequency proximity and can fail when frequency estimates are poor or when distinct signals are closer than the configured association tolerance. The NCO phase is preserved across handoff, but branch-dependent PFB phase and filter transients are not calibrated out. Carrier estimates based on mean phase increment are unreliable for some modulations. Gardner recovery needs more than two samples per symbol, a suitable pulse shape and a credible symbol-rate estimate. CRC verification only checks a supplied checksum against supplied frame bytes; it does not establish protocol identity, FEC correction or authenticity.


## Moving-signal laboratory and frame collection

- `src/tracking-lab.js` generates deterministic block-invariant complex-IQ sweeps with carrier drift, seeded noise, optional fading, dropout intervals and a second independent emission. Its runner exercises the actual PFB → per-channel UASE → automatic association/handoff path and retries all unaccepted PFB input under backpressure.
- Automatic handoff is now hysteretic: an adjacent candidate must persist for the configured number of analysis hits, unless the source channel has met its loss threshold. Events record stable track ID, source/target bins, sample position, estimated RF center, measured NCO phase-continuity error, retained Gardner loop state and synchronization state.
- RF-center tracking unwraps critically sampled PFB aliases against recent adjacent-bin tracks. Without this correction, a tone crossing a channel Nyquist edge can appear to jump by one channel spacing even though its physical RF frequency is continuous.
- The PFB prototype defaults to a 16-tap-per-phase Kaiser window (β=8.6) and a 0.49 channel-normalized cutoff. The window, beta, cutoff and tap count remain configurable. Longer prototypes increase compute and filter latency; a critically sampled PFB still has a finite transition region and cannot perfectly isolate arbitrarily close signals.
- `src/channel-frames.js` provides bounded per-channel queues for frames returned by an explicitly registered parser. It copies and caps the parser-supplied frame bytes, records overflow, and invokes CRC verification only when that parser supplies actual frame bytes and an expected checksum. The AX.25 UI parser is provided but is not registered automatically; an empty parser registry means no frame decode or integrity result.
- CRC-16/CCITT-FALSE and CRC-32/IEEE are verification algorithms only. A matching CRC does not prove sender authenticity, protocol identity or successful FEC; FEC remains unsupported.
- The browser adds a deterministic moving-signal lab and reports automatic handoffs, lost/reacquired tracks and parser-backed CRC states. The simulation is clearly labelled and never presented as live RF.

### Tracking lab validation scope

The deterministic tests cover actual automatic channel-1 to channel-2 handoff through the PFB and rolling UASE, stable track identity, fade/dropout/loss/reacquisition, simultaneous emissions in adjacent channels, block-invariant sweep generation, parser-integrated CRC reporting, bounded frame queues and a Kaiser prototype stop-band check. They do not constitute a hardware receiver qualification or a universal BER/adjacent-channel rejection guarantee.


## Same-channel emission separation and AX.25 UI parsing

- Each rolling PFB channel retains a bounded set of independent emission tracks (maximum 8 detections per channel and 64 tracks overall). A narrowband peak detector complements UASE's grouped spectral emissions so separated carriers are not collapsed into one wide spectral region.
- Each emission owns a phase-continuous complex NCO, bounded FIR history and a low-pass branch. Each branch has its own bounded IQ history and rolling UASE classification/decoder-capability assessment. Track frequency velocity supports association through in-channel frequency crossings.
- Separation is frequency-selective: it can isolate emissions with sufficiently distinct center frequencies and non-overlapping occupied bandwidths. It cannot separate signals occupying the same frequencies merely because they have different identities. It is not blind source separation or multiuser detection. Filters have finite transition width and group delay; branch output remains at the PFB channel sample rate.
- `measureChannelizerPrototypeResponse()` measures complex prototype gain, phase and group delay at a requested residual frequency. Tests quantify same-channel branch rejection using deterministic desired-only and interferer-only vectors. These measurements apply to the tested prototype and tone spacing, not a universal adjacent-channel specification.
- `src/protocols/ax25-ui.js` implements a bounded streaming AX.25 UI-frame deframer over demodulated, NRZI-decoded HDLC bits. It detects 0x7E flags, removes stuffed zeros, checks octet alignment and address termination, parses destination/source/digipeater addresses, accepts UI control frames and extracts PID/information bytes. It returns actual frame body bytes plus received FCS for independent CRC-16/X-25 verification.
- AX.25 parsers register with `inputType: "demodulated-bits"` and receive data through `pushProtocolBits()` / `pushBits()`. Raw IQ is never passed to an HDLC parser. The browser accepts externally demodulated NRZI-decoded bits; AFSK demodulation, NRZI decoding and symbol timing are not claimed.
- Deterministic AX.25 conformance vectors construct a documented UI frame, insert bit stuffing and flags, split the stream at arbitrary boundaries, and verify FCS against CRC-16/X-25. They are reproducible synthetic test captures, not recordings from an over-the-air station. Corrupted FCS is reported failed; no correction is attempted. FEC remains unsupported.

## Safety and scope

Use only signals you are legally permitted to receive and analyze. This project does not attempt to bypass encryption or access controls.

## Architecture

- `src/dsp.js`: FFT and spectrum primitives.
- `src/uase.js`: Universal Adaptive Signal Engine: spectral detection, cyclic autocorrelation, spectral-correlation slices, carrier/timing estimates, synchronization assessment and decoder selection.
- `src/channelizer.js`: bounded polyphase FFT channelizer, automatic channel mapping, phase-continuous NCO, RRC matched filtering and Gardner timing recovery.
- `src/channel-tracker.js`: bounded rolling per-channel UASE, alias-aware stable signal tracks, hysteretic adjacent-bin handoff and synchronization holdover.
- `src/tracking-lab.js`: deterministic moving-signal generator and bounded PFB-to-UASE laboratory runner.
- `src/channel-frames.js`: bounded parser-backed per-channel frame queues with CRC reporting.
- `src/channel-separator.js`: per-emission complex NCO/FIR separation and PFB prototype response calibration.
- `src/protocols/ax25-ui.js`: bounded AX.25 UI HDLC bit parser for externally demodulated, NRZI-decoded bits.
- `src/frame-integrity.js`: CRC-16/CCITT-FALSE and CRC-32/IEEE verification interfaces; FEC explicitly unsupported.
- `src/iq.js`: IQ parsing and validation.
- `src/receiver.js`: adapter lifecycle and synthetic demonstration source.
- `src/streaming.js`: deterministic synthetic block source and timer-free streaming session controller.
- `src/browser-input.js`: bounded shared input pipeline, sequential IQ-file block source, and AudioWorklet microphone bridge.
- `src/audio-ring.js` and `src/audio-capture-worklet.js`: bounded capture ring and AudioWorklet processor.
- `src/worker-dsp-bridge.js` and `src/dsp-worker.js`: bounded ordered Worker queue and worker-side calibrated DSP.
- `src/plugins.js`: plugin lifecycle manager.
- `src/main.js`: browser application.
- `tests/core.test.js`, `tests/browser-input.test.js`, `tests/universal-signal.test.js`, `tests/uase.test.js`, `tests/channelizer.test.js`, `tests/channel-tracker.test.js`, `tests/tracking-lab.test.js`, `tests/channel-frames.test.js`, `tests/channel-separator.test.js`, `tests/ax25-ui.test.js` and `tests/frame-integrity.test.js`: deterministic DSP, input lifecycle, overflow, worker queue, ordering, and reset tests using Node's built-in test runner.

## Status

This is an initial engineering foundation, not a finished SDR receiver. See the repository history for verified incremental commits.
