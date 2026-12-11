import { StreamingIqProcessor } from "./dsp.js";

/** Deterministic complex-tone source with phase continuous across block boundaries. */
export class SyntheticIqBlockSource {
  constructor(sampleRate, { frequencyHz = sampleRate / 1024 * 37, amplitude = 0.7, phase = 0 } = {}) {
    if (!Number.isFinite(sampleRate) || sampleRate <= 0) throw new RangeError("Sample rate must be positive");
    if (!Number.isFinite(frequencyHz) || Math.abs(frequencyHz) >= sampleRate / 2) throw new RangeError("Tone frequency must be inside the Nyquist interval");
    if (!Number.isFinite(amplitude) || amplitude < 0 || amplitude > 1) throw new RangeError("Amplitude must be between 0 and 1");
    if (!Number.isFinite(phase)) throw new RangeError("Phase must be finite");
    this.sampleRate = sampleRate;
    this.frequencyHz = frequencyHz;
    this.amplitude = amplitude;
    this.phase = phase;
    this.sampleIndex = 0;
  }

  nextBlock(length) {
    if (!Number.isSafeInteger(length) || length < 1) throw new RangeError("Block length must be a positive integer");
    const i = new Float64Array(length), q = new Float64Array(length);
    const step = 2 * Math.PI * this.frequencyHz / this.sampleRate;
    for (let n = 0; n < length; n++) {
      const angle = this.phase + (this.sampleIndex + n) * step;
      i[n] = this.amplitude * Math.cos(angle);
      q[n] = this.amplitude * Math.sin(angle);
    }
    this.sampleIndex += length;
    return { i, q, startSample: this.sampleIndex - length, sampleRate: this.sampleRate, format: "synthetic-complex-tone" };
  }

  reset() { this.sampleIndex = 0; }
}

/** Timer-free session controller; the browser owns scheduling, tests own deterministic stepping. */
export class StreamingIqSession {
  constructor(sampleRate, {
    fftSize = 1024,
    hopSize = fftSize / 2,
    blockSize = 256,
    maxBufferedSamples = fftSize * 2,
    maxFramesPerPush = 4,
    frequencyHz = sampleRate / fftSize * Math.min(37, Math.max(1, Math.floor(fftSize / 4))),
    amplitude = 0.7,
    window = "hann"
  } = {}) {
    if (!Number.isSafeInteger(blockSize) || blockSize < 1) throw new RangeError("blockSize must be a positive integer");
    this.options = { fftSize, hopSize, blockSize, maxBufferedSamples, maxFramesPerPush, frequencyHz, amplitude, window };
    this.sampleRate = sampleRate;
    this.source = new SyntheticIqBlockSource(sampleRate, { frequencyHz, amplitude });
    this.processor = new StreamingIqProcessor(sampleRate, { fftSize, hopSize, maxBufferedSamples, maxFramesPerPush, window });
    this.running = false;
    this.backpressureEvents = 0;
    this.blocksGenerated = 0;
  }

  start() { this.running = true; return this.snapshot(); }
  stop() { this.running = false; return this.snapshot(); }

  step() {
    if (!this.running) throw new Error("Streaming session is stopped");
    const block = this.source.nextBlock(this.options.blockSize);
    this.blocksGenerated++;
    const frames = [];
    let offset = 0;
    while (offset < block.i.length) {
      const result = this.processor.push(block.i.subarray(offset), block.q.subarray(offset));
      offset += result.acceptedSamples;
      frames.push(...result.frames);
      if (result.backpressure) this.backpressureEvents++;
      if (result.acceptedSamples === 0 && result.frames.length === 0) throw new Error("Streaming processor made no progress under backpressure");
    }
    while (this.processor.bufferedSamples >= this.processor.fftSize) {
      const drained = this.processor.push(new Float64Array(0), new Float64Array(0));
      frames.push(...drained.frames);
      if (drained.frames.length === 0) break;
    }
    return { frames, block, blockStartSample: block.startSample, blockSamples: block.i.length, ...this.snapshot() };
  }

  reset() {
    this.running = false;
    this.source.reset();
    this.processor.reset();
    this.backpressureEvents = 0;
    this.blocksGenerated = 0;
    return this.snapshot();
  }

  snapshot() {
    return {
      running: this.running,
      bufferedSamples: this.processor.bufferedSamples,
      bufferCapacity: this.processor.maxBufferedSamples,
      totalAcceptedSamples: this.processor.totalAcceptedSamples,
      framesEmitted: this.processor.framesEmitted,
      backpressureEvents: this.backpressureEvents,
      blocksGenerated: this.blocksGenerated
    };
  }
}
