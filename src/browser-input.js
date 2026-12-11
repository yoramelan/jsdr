import { StreamingIqProcessor } from "./dsp.js";

const DEFAULT_FFT_SIZE = 1024;

function deliverAll(processor, i, q) {
  const frames = [];
  let offset = 0;
  while (offset < i.length) {
    const result = processor.push(i.subarray(offset), q.subarray(offset));
    offset += result.acceptedSamples;
    frames.push(...result.frames);
    if (result.acceptedSamples === 0 && result.frames.length === 0) {
      throw new Error("Input pipeline stalled under backpressure");
    }
  }
  while (processor.bufferedSamples >= processor.fftSize) {
    const result = processor.push(new Float64Array(0), new Float64Array(0));
    frames.push(...result.frames);
    if (!result.frames.length) break;
  }
  return frames;
}

/** Common bounded DSP sink for distinct audio-baseband and complex-IQ sources. */
export class StreamingInputPipeline {
  constructor(sampleRate, { mode = "complex-iq", fftSize = DEFAULT_FFT_SIZE, hopSize = fftSize / 2,
    maxBufferedSamples = fftSize * 8, maxFramesPerPush = 16, window = "hann" } = {}) {
    if (mode !== "complex-iq" && mode !== "audio-baseband") throw new RangeError("mode must be complex-iq or audio-baseband");
    this.mode = mode;
    this.processor = new StreamingIqProcessor(sampleRate, { fftSize, hopSize, maxBufferedSamples, maxFramesPerPush, window });
    this.sampleRate = sampleRate;
    this.blocks = 0;
    this.samples = 0;
    this.frames = 0;
    this.running = false;
  }

  start() { this.running = true; return this.snapshot(); }
  stop() { this.running = false; return this.snapshot(); }

  push(i, q) {
    if (!this.running) throw new Error("Input pipeline is stopped");
    if (!i || !q || i.length !== q.length) throw new RangeError("I and Q block lengths must match");
    const frames = deliverAll(this.processor, i, q);
    this.blocks++;
    this.samples += i.length;
    this.frames += frames.length;
    return { frames, ...this.snapshot() };
  }

  snapshot() {
    return {
      mode: this.mode, running: this.running, sampleRate: this.sampleRate,
      bufferedSamples: this.processor.bufferedSamples,
      bufferCapacity: this.processor.maxBufferedSamples,
      acceptedSamples: this.samples, framesEmitted: this.frames, blocksReceived: this.blocks
    };
  }

  reset() {
    this.processor.reset();
    this.blocks = this.samples = this.frames = 0;
    this.running = false;
    return this.snapshot();
  }
}

/** Sequential bounded reader over already validated user-provided complex IQ samples. */
export class IqFileBlockSource {
  constructor(iq, { blockSize = 4096 } = {}) {
    if (!iq || !iq.i || !iq.q || iq.i.length !== iq.q.length) throw new TypeError("Expected matching I/Q arrays");
    if (!Number.isSafeInteger(blockSize) || blockSize < 1) throw new RangeError("blockSize must be a positive integer");
    if (!Number.isFinite(iq.sampleRate) || iq.sampleRate <= 0) throw new RangeError("IQ sample rate must be positive");
    this.iq = iq;
    this.blockSize = blockSize;
    this.offset = 0;
  }

  get done() { return this.offset >= this.iq.i.length; }
  nextBlock() {
    if (this.done) return null;
    const startSample = this.offset, end = Math.min(this.offset + this.blockSize, this.iq.i.length);
    this.offset = end;
    return {
      i: this.iq.i.subarray(startSample, end), q: this.iq.q.subarray(startSample, end),
      startSample, sampleRate: this.iq.sampleRate, format: this.iq.format ?? "user-iq"
    };
  }
  reset() { this.offset = 0; }
}

/**
 * Captures microphone/line input as real-valued audio baseband (Q=0).
 * This is not a complex RF-IQ receiver. getUserMedia permission is requested only on start.
 */
export class BrowserAudioInputBridge {
  constructor({ mediaDevices = globalThis.navigator?.mediaDevices, AudioContextClass = globalThis.AudioContext ?? globalThis.webkitAudioContext,
    fftSize = DEFAULT_FFT_SIZE, hopSize = fftSize / 2, maxBufferedSamples = fftSize * 8, maxFramesPerPush = 16 } = {}) {
    this.mediaDevices = mediaDevices;
    this.AudioContextClass = AudioContextClass;
    this.options = { fftSize, hopSize, maxBufferedSamples, maxFramesPerPush };
    this.stream = null;
    this.context = null;
    this.source = null;
    this.processorNode = null;
    this.pipeline = null;
    this.onFrames = null;
    this.onError = null;
    this._starting = false;
    this._generation = 0;
  }

  get running() { return Boolean(this.pipeline?.running && this.stream); }

  async start({ onFrames, onError } = {}) {
    if (this.running || this._starting) throw new Error("Audio input is already active or starting");
    if (!this.mediaDevices?.getUserMedia) throw new Error("Microphone capture is unavailable in this browser or context");
    if (typeof this.AudioContextClass !== "function") throw new Error("Web Audio API is unavailable");
    this._starting = true;
    const generation = ++this._generation;
    this.onFrames = typeof onFrames === "function" ? onFrames : () => {};
    this.onError = typeof onError === "function" ? onError : () => {};
    try {
      this.stream = await this.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false }, video: false
      });
      if (generation !== this._generation) {
        for (const track of this.stream.getTracks()) track.stop();
        this.stream = null;
        throw new Error("Audio input start was cancelled");
      }
      this.context = new this.AudioContextClass();
      if (this.context.state === "suspended") await this.context.resume();
      this.source = this.context.createMediaStreamSource(this.stream);
      this.processorNode = this.context.createScriptProcessor(4096, 1, 1);
      this.pipeline = new StreamingInputPipeline(this.context.sampleRate, {
        ...this.options, mode: "audio-baseband"
      });
      this.pipeline.start();
      this.processorNode.onaudioprocess = event => {
        if (!this.running) return;
        try {
          const channel = event.inputBuffer.getChannelData(0);
          const i = Float64Array.from(channel), q = new Float64Array(channel.length);
          const result = this.pipeline.push(i, q);
          this.onFrames(result.frames, { ...result, source: "microphone-audio", signalType: "real-audio-baseband" });
        } catch (error) {
          this.onError(error);
          void this.stop();
        }
      };
      this.source.connect(this.processorNode);
      this.processorNode.connect(this.context.destination);
      for (const track of this.stream.getAudioTracks()) track.addEventListener?.("ended", () => { void this.stop(); }, { once: true });
      return { sampleRate: this.context.sampleRate, signalType: "real-audio-baseband", source: "microphone-audio" };
    } catch (error) {
      await this.stop();
      throw error;
    } finally {
      this._starting = false;
    }
  }

  async stop() {
    this._generation++;
    if (this.pipeline) this.pipeline.stop();
    if (this.processorNode) {
      this.processorNode.onaudioprocess = null;
      try { this.processorNode.disconnect(); } catch {}
    }
    if (this.source) { try { this.source.disconnect(); } catch {} }
    if (this.stream) for (const track of this.stream.getTracks()) track.stop();
    const context = this.context;
    this.processorNode = this.source = this.stream = this.context = null;
    this.pipeline = null;
    this.onFrames = this.onError = null;
    if (context && context.state !== "closed") {
      try { await context.close(); } catch {}
    }
  }
}
