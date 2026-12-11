import test from "node:test";
import assert from "node:assert/strict";
import { StreamingInputPipeline, IqFileBlockSource, BrowserAudioInputBridge } from "../src/browser-input.js";
import { AudioRingBuffer } from "../src/audio-ring.js";
import { BoundedDspWorkerBridge } from "../src/worker-dsp-bridge.js";

test("bounded input pipeline distinguishes real audio baseband from complex IQ", () => {
  const audio = new StreamingInputPipeline(48000, { mode: "audio-baseband", fftSize: 128, hopSize: 64, maxBufferedSamples: 512 });
  assert.equal(audio.snapshot().mode, "audio-baseband");
  assert.throws(() => audio.push(new Float64Array(128), new Float64Array(128)), /stopped/);
  audio.start();
  const i = Float64Array.from({ length: 512 }, (_, n) => 0.25 * Math.sin(2 * Math.PI * 8 * n / 128));
  const result = audio.push(i, new Float64Array(i.length));
  assert.equal(result.acceptedSamples, 512);
  assert.equal(result.mode, "audio-baseband");
  assert.equal(result.framesEmitted, 7);
  assert.ok(result.bufferedSamples <= result.bufferCapacity);
  audio.stop();
  assert.throws(() => audio.push(i, new Float64Array(i.length)), /stopped/);
});

test("bounded complex-IQ pipeline produces calibrated tone spectrum and counts blocks", () => {
  const n = 256, rate = 256, pipeline = new StreamingInputPipeline(rate, { mode: "complex-iq", fftSize: n, hopSize: n, maxBufferedSamples: n * 2, window: "rect" });
  const i = new Float64Array(n), q = new Float64Array(n);
  for (let k = 0; k < n; k++) { i[k] = 0.4 * Math.cos(2 * Math.PI * 19 * k / n); q[k] = 0.4 * Math.sin(2 * Math.PI * 19 * k / n); }
  pipeline.start();
  const out = pipeline.push(i, q);
  assert.equal(out.frames.length, 1);
  const spectrum = out.frames[0].spectrum, peak = spectrum.powerDbfs.indexOf(Math.max(...spectrum.powerDbfs));
  assert.equal(spectrum.frequencies[peak], 19);
  assert.ok(Math.abs(spectrum.powerDbfs[peak] - 20 * Math.log10(0.4)) < 1e-9);
  assert.equal(out.blocksReceived, 1);
  assert.equal(out.acceptedSamples, n);
});

test("IQ file source emits bounded sequential blocks with stable offsets and reset", () => {
  const iq = { i: Float64Array.from({ length: 11 }, (_, n) => n), q: new Float64Array(11), sampleRate: 96000, format: "int16le" };
  const source = new IqFileBlockSource(iq, { blockSize: 4 });
  const a = source.nextBlock(), b = source.nextBlock(), c = source.nextBlock();
  assert.deepEqual([a.startSample, b.startSample, c.startSample], [0, 4, 8]);
  assert.deepEqual([a.i.length, b.i.length, c.i.length], [4, 4, 3]);
  assert.equal(source.done, true);
  assert.equal(source.nextBlock(), null);
  source.reset();
  assert.equal(source.nextBlock().startSample, 0);
});

test("audio ring is bounded, preserves unread samples, counts overflow and resets", () => {
  const ring = new AudioRingBuffer(5);
  assert.equal(ring.write(Float32Array.from([1, 2, 3, 4])).acceptedSamples, 4);
  assert.equal(ring.write(Float32Array.from([5, 6, 7])).droppedSamples, 2);
  assert.deepEqual([...ring.read(3)], [1, 2, 3]);
  ring.write(Float32Array.from([8, 9, 10]));
  assert.deepEqual([...ring.read(8)], [4, 5, 8, 9, 10]);
  assert.equal(ring.snapshot().droppedSamples, 2);
  ring.reset();
  assert.deepEqual(ring.snapshot(), { capacity: 5, bufferedSamples: 0, droppedSamples: 0, totalWritten: 0, totalRead: 0 });
});

class FakeWorker {
  constructor() { this.messages = []; this.terminated = false; }
  postMessage(message) { this.messages.push(message); }
  emit(data) { this.onmessage?.({ data }); }
  terminate() { this.terminated = true; }
}

test("DSP worker queue is bounded and delivers out-of-order results in sample order", async () => {
  const worker = new FakeWorker(), delivered = [];
  let now = 10;
  const bridge = new BoundedDspWorkerBridge(worker, { maxPendingBlocks: 2, now: () => now++, onResult: result => delivered.push(result.sequence) });
  const ready = bridge.initialize(48000, { fftSize: 128 });
  worker.emit({ type: "ready", generation: 1 });
  await ready;
  assert.equal(bridge.push(Float32Array.of(1, 2)), true);
  assert.equal(bridge.push(Float32Array.of(3, 4)), true);
  assert.equal(bridge.push(Float32Array.of(5)), false);
  assert.equal(bridge.pendingBlocks, 2);
  worker.emit({ type: "result", generation: 1, sequence: 1, frames: [], processingMs: 2 });
  assert.deepEqual(delivered, []);
  worker.emit({ type: "result", generation: 1, sequence: 0, frames: [], processingMs: 1 });
  assert.deepEqual(delivered, [0, 1]);
  assert.equal(bridge.pendingBlocks, 0);
  assert.equal(bridge.snapshot().maxObservedPending, 2);
  assert.ok(bridge.snapshot().roundTripLatencyMs >= 0);
  bridge.stop();
  assert.equal(worker.terminated, true);
});

test("DSP worker reset invalidates stale results and restarts sequence ordering", async () => {
  const worker = new FakeWorker(), delivered = [];
  const bridge = new BoundedDspWorkerBridge(worker, { onResult: result => delivered.push(result.sequence) });
  const ready = bridge.initialize(48000);
  worker.emit({ type: "ready", generation: 1 });
  await ready;
  bridge.push(Float32Array.of(1));
  bridge.reset();
  assert.equal(bridge.snapshot().generation, 2);
  bridge.push(Float32Array.of(2));
  worker.emit({ type: "result", generation: 1, sequence: 0, frames: [], processingMs: 5 });
  worker.emit({ type: "result", generation: 2, sequence: 0, frames: [], processingMs: 1 });
  assert.deepEqual(delivered, [0]);
  assert.equal(bridge.pendingBlocks, 0);
  bridge.stop();
});

test("AudioWorklet microphone bridge requests constrained permission, streams audio and cleans resources", async () => {
  const tracks = [{ stopped: 0, stop() { this.stopped++; }, addEventListener() {} }];
  const source = { connect() {}, disconnect() { this.disconnected = true; } };
  class FakeNode {
    constructor() { this.port = { onmessage: null, sent: [], postMessage(message) { this.sent.push(message); }, close() { this.closed = true; } }; }
    connect() {}
    disconnect() { this.disconnected = true; }
    addEventListener() {}
  }
  const context = {
    state: "running", sampleRate: 44100, destination: {}, audioWorklet: { async addModule(url) { this.url = url; } },
    createMediaStreamSource() { return source; },
    async close() { this.state = "closed"; this.closed = true; }
  };
  let constraints, intervalCallback, cleared = false, frames = 0, overflows = 0;
  const bridge = new BrowserAudioInputBridge({
    mediaDevices: { async getUserMedia(value) { constraints = value; return { getTracks: () => tracks, getAudioTracks: () => tracks }; } },
    AudioContextClass: class { constructor() { return context; } }, AudioWorkletNodeClass: FakeNode, WorkerClass: null,
    fftSize: 128, hopSize: 128, workletCapacity: 256,
    setIntervalFn: callback => { intervalCallback = callback; return 7; }, clearIntervalFn: id => { cleared = id === 7; }
  });
  const started = await bridge.start({ onFrames: (result, metrics) => { frames += result.length; assert.equal(metrics.signalType, "real-audio-baseband"); },
    onOverflow: event => { overflows += event.droppedSamples; } });
  assert.equal(started.sampleRate, 44100);
  assert.equal(started.processingMode, "main-thread-fallback");
  assert.equal(bridge.running, true);
  assert.equal(constraints.audio.echoCancellation, false);
  assert.equal(constraints.audio.noiseSuppression, false);
  assert.equal(constraints.audio.autoGainControl, false);
  intervalCallback();
  assert.equal(bridge.captureNode.port.sent[0].type, "pull");
  const samples = Float32Array.from({ length: 128 }, (_, n) => Math.sin(2 * Math.PI * 8 * n / 128));
  bridge.captureNode.port.onmessage({ data: { type: "samples", buffer: samples.buffer, bufferedSamples: 0, droppedSamples: 0 } });
  assert.equal(frames, 1);
  bridge.captureNode.port.onmessage({ data: { type: "samples", buffer: new Float32Array(0).buffer, bufferedSamples: 0, droppedSamples: 3 } });
  assert.equal(overflows, 3);
  assert.equal(bridge.snapshot().droppedSamples, 3);
  await bridge.stop();
  assert.equal(tracks[0].stopped, 1);
  assert.equal(bridge.captureNode, null);
  assert.equal(source.disconnected, true);
  assert.equal(context.closed, true);
  assert.equal(cleared, true);
  assert.equal(bridge.running, false);
});

test("AudioWorklet bridge releases media when AudioWorklet setup fails", async () => {
  let stopped = 0;
  const bridge = new BrowserAudioInputBridge({
    mediaDevices: { async getUserMedia() { return { getTracks: () => [{ stop() { stopped++; } }], getAudioTracks: () => [] }; } },
    AudioContextClass: class { constructor() { return { state: "running", sampleRate: 48000, audioWorklet: null, async close() { this.state = "closed"; } }; } },
    AudioWorkletNodeClass: class {}, WorkerClass: null
  });
  await assert.rejects(bridge.start(), /AudioWorklet is unavailable/);
  assert.equal(stopped, 1);
  assert.equal(bridge.running, false);
});

test("stop cancels pending microphone permission and stops late-granted tracks", async () => {
  let resolvePermission, stopped = 0;
  const bridge = new BrowserAudioInputBridge({
    mediaDevices: { getUserMedia() { return new Promise(resolve => { resolvePermission = resolve; }); } },
    AudioContextClass: class {}, AudioWorkletNodeClass: class {}, WorkerClass: null
  });
  const starting = bridge.start();
  await bridge.stop();
  resolvePermission({ getTracks: () => [{ stop() { stopped++; } }], getAudioTracks: () => [] });
  await assert.rejects(starting, /cancelled/);
  assert.equal(stopped, 1);
  assert.equal(bridge.running, false);
});

test("AudioWorklet bridge reset clears DSP state and ignores stale capture epochs", async () => {
  const tracks = [{ stop() {}, addEventListener() {} }];
  class FakeNode { constructor() { this.port = { onmessage: null, sent: [], postMessage(message) { this.sent.push(message); } }; } connect() {} disconnect() {} addEventListener() {} }
  const context = { state: "running", sampleRate: 48000, destination: {}, audioWorklet: { async addModule() {} },
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; }, async close() { this.state = "closed"; } };
  const bridge = new BrowserAudioInputBridge({
    mediaDevices: { async getUserMedia() { return { getTracks: () => tracks, getAudioTracks: () => tracks }; } },
    AudioContextClass: class { constructor() { return context; } }, AudioWorkletNodeClass: FakeNode, WorkerClass: null,
    fftSize: 128, hopSize: 128, setIntervalFn: () => 1, clearIntervalFn: () => {}
  });
  await bridge.start();
  const before = bridge.snapshot().acceptedSamples;
  bridge.reset();
  assert.equal(bridge.snapshot().acceptedSamples, 0);
  assert.equal(bridge.pipeline.running, true);
  assert.equal(bridge.captureNode.port.sent.at(-1).type, "reset");
  assert.equal(bridge.captureNode.port.sent.at(-1).epoch, 1);
  const stale = Float32Array.from({ length: 128 }, () => 0.1);
  bridge.captureNode.port.onmessage({ data: { type: "samples", epoch: 0, buffer: stale.buffer, bufferedSamples: 0, droppedSamples: 0 } });
  assert.equal(bridge.snapshot().acceptedSamples, 0);
  assert.equal(before, 0);
  await bridge.stop();
});
