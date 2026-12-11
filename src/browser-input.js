import { StreamingIqProcessor } from "./dsp.js";
import { BoundedDspWorkerBridge } from "./worker-dsp-bridge.js";

const DEFAULT_FFT_SIZE = 1024;

function deliverAll(processor, i, q) {
  const frames = [];
  let offset = 0;
  while (offset < i.length) {
    const result = processor.push(i.subarray(offset), q.subarray(offset));
    offset += result.acceptedSamples;
    frames.push(...result.frames);
    if (result.acceptedSamples === 0 && result.frames.length === 0) throw new Error("Input pipeline stalled under backpressure");
  }
  while (processor.bufferedSamples >= processor.fftSize) {
    const result = processor.push(new Float64Array(0), new Float64Array(0));
    frames.push(...result.frames);
    if (!result.frames.length) break;
  }
  return frames;
}

export class StreamingInputPipeline {
  constructor(sampleRate, { mode = "complex-iq", fftSize = DEFAULT_FFT_SIZE, hopSize = fftSize / 2,
    maxBufferedSamples = fftSize * 8, maxFramesPerPush = 16, window = "hann" } = {}) {
    if (mode !== "complex-iq" && mode !== "audio-baseband") throw new RangeError("mode must be complex-iq or audio-baseband");
    this.mode = mode;
    this.processor = new StreamingIqProcessor(sampleRate, { fftSize, hopSize, maxBufferedSamples, maxFramesPerPush, window });
    this.sampleRate = sampleRate;
    this.blocks = this.samples = this.frames = 0;
    this.running = false;
  }
  start() { this.running = true; return this.snapshot(); }
  stop() { this.running = false; return this.snapshot(); }
  push(i, q) {
    if (!this.running) throw new Error("Input pipeline is stopped");
    if (!i || !q || i.length !== q.length) throw new RangeError("I and Q block lengths must match");
    const frames = deliverAll(this.processor, i, q);
    this.blocks++; this.samples += i.length; this.frames += frames.length;
    return { frames, ...this.snapshot() };
  }
  snapshot() {
    return { mode: this.mode, running: this.running, sampleRate: this.sampleRate, bufferedSamples: this.processor.bufferedSamples,
      bufferCapacity: this.processor.maxBufferedSamples, acceptedSamples: this.samples, framesEmitted: this.frames, blocksReceived: this.blocks };
  }
  reset() { this.processor.reset(); this.blocks = this.samples = this.frames = 0; this.running = false; return this.snapshot(); }
}

export class IqFileBlockSource {
  constructor(iq, { blockSize = 4096 } = {}) {
    if (!iq || !iq.i || !iq.q || iq.i.length !== iq.q.length) throw new TypeError("Expected matching I/Q arrays");
    if (!Number.isSafeInteger(blockSize) || blockSize < 1) throw new RangeError("blockSize must be a positive integer");
    if (!Number.isFinite(iq.sampleRate) || iq.sampleRate <= 0) throw new RangeError("IQ sample rate must be positive");
    this.iq = iq; this.blockSize = blockSize; this.offset = 0;
  }
  get done() { return this.offset >= this.iq.i.length; }
  nextBlock() {
    if (this.done) return null;
    const startSample = this.offset, end = Math.min(this.offset + this.blockSize, this.iq.i.length);
    this.offset = end;
    return { i: this.iq.i.subarray(startSample, end), q: this.iq.q.subarray(startSample, end), startSample,
      sampleRate: this.iq.sampleRate, format: this.iq.format ?? "user-iq" };
  }
  reset() { this.offset = 0; }
}

/** AudioWorklet capture with a bounded worklet ring and optional bounded DSP Worker. */
export class BrowserAudioInputBridge {
  constructor({ mediaDevices = globalThis.navigator?.mediaDevices,
    AudioContextClass = globalThis.AudioContext ?? globalThis.webkitAudioContext,
    AudioWorkletNodeClass = globalThis.AudioWorkletNode, WorkerClass = globalThis.Worker,
    workletModuleUrl = new URL("./audio-capture-worklet.js", import.meta.url),
    workerModuleUrl = new URL("./dsp-worker.js", import.meta.url),
    fftSize = DEFAULT_FFT_SIZE, hopSize = fftSize / 2, maxBufferedSamples = fftSize * 8, maxFramesPerPush = 16,
    workletCapacity = 16384, pullSize = 2048, pullIntervalMs = 8, maxPendingBlocks = 4,
    setIntervalFn = globalThis.setInterval, clearIntervalFn = globalThis.clearInterval } = {}) {
    this.mediaDevices = mediaDevices; this.AudioContextClass = AudioContextClass; this.AudioWorkletNodeClass = AudioWorkletNodeClass;
    this.WorkerClass = WorkerClass; this.workletModuleUrl = workletModuleUrl; this.workerModuleUrl = workerModuleUrl;
    this.options = { fftSize, hopSize, maxBufferedSamples, maxFramesPerPush };
    this.workletCapacity = workletCapacity; this.pullSize = pullSize; this.pullIntervalMs = pullIntervalMs;
    this.maxPendingBlocks = maxPendingBlocks; this.setIntervalFn = setIntervalFn; this.clearIntervalFn = clearIntervalFn;
    this.stream = this.context = this.source = this.captureNode = this.workerBridge = this.pipeline = null;
    this.pullTimer = null; this.onFrames = this.onError = this.onOverflow = null;
    this._starting = false; this._generation = 0; this._running = false; this._pullPending = false;
    this._droppedSamples = 0; this._captureEpoch = 0; this._acceptedSamples = 0; this._framesEmitted = 0; this._blocksReceived = 0;
    this._processingLatencyMs = 0; this._roundTripLatencyMs = 0; this._fallback = false;
  }
  get running() { return this._running && Boolean(this.stream); }
  snapshot() {
    const worker = this.workerBridge?.snapshot();
    return { mode: "audio-baseband", running: this.running, sampleRate: this.context?.sampleRate ?? 0,
      bufferedSamples: this._workletBuffered ?? 0, bufferCapacity: this.workletCapacity,
      acceptedSamples: this._acceptedSamples, framesEmitted: this._framesEmitted, blocksReceived: this._blocksReceived,
      droppedSamples: this._droppedSamples, pendingBlocks: worker?.pendingBlocks ?? 0,
      maxPendingBlocks: worker?.maxPendingBlocks ?? 0, processingLatencyMs: this._processingLatencyMs,
      roundTripLatencyMs: this._roundTripLatencyMs, processingMode: this._fallback ? "main-thread-fallback" : "worker" };
  }
  _deliver(frames, metrics = {}) {
    this._framesEmitted += frames.length;
    this.onFrames?.(frames, { ...this.snapshot(), ...metrics, source: "microphone-audio", signalType: "real-audio-baseband" });
  }
  _handleSamples(message) {
    if (message.epoch !== undefined && message.epoch !== this._captureEpoch) return;
    this._pullPending = false;
    if (!this.running) return;
    this._workletBuffered = message.bufferedSamples;
    const dropped = Number(message.droppedSamples) || 0;
    if (dropped > this._droppedSamples) {
      const delta = dropped - this._droppedSamples;
      this._droppedSamples = dropped;
      this.onOverflow?.({ droppedSamples: delta, totalDroppedSamples: dropped, ...this.snapshot() });
    }
    const samples = new Float32Array(message.buffer);
    if (!samples.length) return;
    this._blocksReceived++;
    if (this.workerBridge) {
      if (this.workerBridge.push(samples)) this._acceptedSamples += samples.length;
      else {
        this._droppedSamples += samples.length;
        this.onOverflow?.({ droppedSamples: samples.length, totalDroppedSamples: this._droppedSamples, reason: "worker-queue-full", ...this.snapshot() });
      }
    } else {
      this._acceptedSamples += samples.length;
      const started = performance.now();
      try {
        const i = Float64Array.from(samples), q = new Float64Array(samples.length);
        const result = this.pipeline.push(i, q);
        this._processingLatencyMs = performance.now() - started;
        this._deliver(result.frames, result);
      } catch (error) { this.onError?.(error); void this.stop(); }
    }
  }
  _requestPull() {
    if (!this.running || this._pullPending) return;
    if (this.workerBridge && !this.workerBridge.canAccept) return;
    this._pullPending = true;
    this.captureNode.port.postMessage({ type: "pull", epoch: this._captureEpoch, maxSamples: this.pullSize });
  }
  async start({ onFrames, onError, onOverflow } = {}) {
    if (this.running || this._starting) throw new Error("Audio input is already active or starting");
    if (!this.mediaDevices?.getUserMedia) throw new Error("Microphone capture is unavailable in this browser or context");
    if (typeof this.AudioContextClass !== "function") throw new Error("Web Audio API is unavailable");
    this._starting = true; this._fallback = false; const generation = ++this._generation;
    this.onFrames = typeof onFrames === "function" ? onFrames : () => {};
    this.onError = typeof onError === "function" ? onError : () => {};
    this.onOverflow = typeof onOverflow === "function" ? onOverflow : () => {};
    try {
      this.stream = await this.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false }, video: false });
      if (generation !== this._generation) {
        for (const track of this.stream.getTracks()) track.stop();
        this.stream = null; throw new Error("Audio input start was cancelled");
      }
      this.context = new this.AudioContextClass();
      if (this.context.state === "suspended") await this.context.resume();
      if (generation !== this._generation) throw new Error("Audio input start was cancelled");
      if (!this.context.audioWorklet?.addModule || typeof this.AudioWorkletNodeClass !== "function") {
        throw new Error("AudioWorklet is unavailable; microphone capture requires a secure context and AudioWorklet support");
      }
      await this.context.audioWorklet.addModule(this.workletModuleUrl);
      if (generation !== this._generation) throw new Error("Audio input start was cancelled");
      this.source = this.context.createMediaStreamSource(this.stream);
      this.captureNode = new this.AudioWorkletNodeClass(this.context, "aurora-audio-capture", {
        numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1], processorOptions: { capacity: this.workletCapacity }
      });
      this.captureNode.port.onmessage = event => {
        const message = event.data ?? {};
        if (message.type === "samples") this._handleSamples(message);
      };
      this.captureNode.addEventListener?.("processorerror", () => {
        const error = new Error("AudioWorklet processor failed");
        this.onError?.(error); void this.stop();
      });
      this.source.connect(this.captureNode);
      this.captureNode.connect(this.context.destination);
      this._running = true;
      if (typeof this.WorkerClass === "function") {
        try {
          const worker = new this.WorkerClass(this.workerModuleUrl, { type: "module", name: "aurora-dsp" });
          this.workerBridge = new BoundedDspWorkerBridge(worker, {
            maxPendingBlocks: this.maxPendingBlocks,
            onResult: result => {
              this._processingLatencyMs = result.processingMs;
              this._roundTripLatencyMs = result.roundTripMs;
              this._deliver(result.frames, result.metrics);
            },
            onError: error => { this.onError?.(error); void this.stop(); }
          });
          await this.workerBridge.initialize(this.context.sampleRate, this.options);
          if (generation !== this._generation) throw new Error("Audio input start was cancelled");
        } catch (error) {
          this.workerBridge?.stop(); this.workerBridge = null;
          if (error?.message === "Audio input start was cancelled") throw error;
          this._fallback = true;
        }
      } else this._fallback = true;
      if (this._fallback) {
        this.pipeline = new StreamingInputPipeline(this.context.sampleRate, { ...this.options, mode: "audio-baseband" });
        this.pipeline.start();
      }
      this.pullTimer = this.setIntervalFn(() => this._requestPull(), this.pullIntervalMs);
      for (const track of this.stream.getAudioTracks()) track.addEventListener?.("ended", () => { void this.stop(); }, { once: true });
      return { sampleRate: this.context.sampleRate, signalType: "real-audio-baseband", source: "microphone-audio",
        processingMode: this._fallback ? "main-thread-fallback" : "worker" };
    } catch (error) {
      await this.stop(); throw error;
    } finally { this._starting = false; }
  }
  reset() {
    this._droppedSamples = this._acceptedSamples = this._framesEmitted = this._blocksReceived = 0;
    this._processingLatencyMs = this._roundTripLatencyMs = 0;
    this.workerBridge?.reset();
    if (this.pipeline) { this.pipeline.reset(); this.pipeline.start(); }
    this._captureEpoch++; this._pullPending = false;
    this.captureNode?.port.postMessage({ type: "reset", epoch: this._captureEpoch });
    this._workletBuffered = 0;
    return this.snapshot();
  }
  async stop() {
    this._generation++; this._running = false;
    if (this.pullTimer !== null) this.clearIntervalFn(this.pullTimer);
    this.pullTimer = null; this._pullPending = false;
    if (this.pipeline) this.pipeline.stop();
    this.workerBridge?.stop(); this.workerBridge = null;
    if (this.captureNode) {
      this.captureNode.port.onmessage = null;
      try { this.captureNode.port.postMessage({ type: "stop" }); } catch {}
      try { this.captureNode.port.close?.(); } catch {}
      try { this.captureNode.disconnect(); } catch {}
    }
    if (this.source) { try { this.source.disconnect(); } catch {} }
    if (this.stream) for (const track of this.stream.getTracks()) track.stop();
    const context = this.context;
    this.captureNode = this.source = this.stream = this.context = this.pipeline = null;
    this.onFrames = this.onError = this.onOverflow = null;
    if (context && context.state !== "closed") { try { await context.close(); } catch {} }
  }
}
