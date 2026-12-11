import test from "node:test";
import assert from "node:assert/strict";
import { StreamingInputPipeline, IqFileBlockSource, BrowserAudioInputBridge } from "../src/browser-input.js";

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

test("microphone bridge requests constrained audio permission and cleans every resource on stop", async () => {
  const tracks = [{ stopped: 0, stop() { this.stopped++; }, addEventListener() {} }];
  const processor = { onaudioprocess: null, connect() {}, disconnect() { this.disconnected = true; } };
  const source = { connect() {}, disconnect() { this.disconnected = true; } };
  const context = {
    state: "running", sampleRate: 44100, destination: {},
    createMediaStreamSource() { return source; },
    createScriptProcessor(size, inputs, outputs) { assert.deepEqual([size, inputs, outputs], [4096, 1, 1]); return processor; },
    async close() { this.state = "closed"; this.closed = true; }
  };
  let constraints;
  const bridge = new BrowserAudioInputBridge({
    mediaDevices: { async getUserMedia(value) { constraints = value; return { getTracks: () => tracks, getAudioTracks: () => tracks }; } },
    AudioContextClass: class { constructor() { return context; } }
  });
  const started = await bridge.start();
  assert.equal(started.sampleRate, 44100);
  assert.equal(started.signalType, "real-audio-baseband");
  assert.equal(bridge.running, true);
  assert.equal(constraints.audio.echoCancellation, false);
  assert.equal(constraints.audio.noiseSuppression, false);
  await bridge.stop();
  assert.equal(tracks[0].stopped, 1);
  assert.equal(processor.onaudioprocess, null);
  assert.equal(processor.disconnected, true);
  assert.equal(source.disconnected, true);
  assert.equal(context.closed, true);
  assert.equal(bridge.running, false);
});

test("microphone bridge releases acquired media if audio context setup fails", async () => {
  let stopped = 0;
  const bridge = new BrowserAudioInputBridge({
    mediaDevices: { async getUserMedia() { return { getTracks: () => [{ stop() { stopped++; } }], getAudioTracks: () => [] }; } },
    AudioContextClass: class { constructor() { throw new Error("audio context failure"); } }
  });
  await assert.rejects(bridge.start(), /audio context failure/);
  assert.equal(stopped, 1);
  assert.equal(bridge.running, false);
});

test("microphone stop cancels a pending permission request without leaking late tracks", async () => {
  let resolvePermission, stopped = 0;
  const bridge = new BrowserAudioInputBridge({
    mediaDevices: { getUserMedia() { return new Promise(resolve => { resolvePermission = resolve; }); } },
    AudioContextClass: class {}
  });
  const starting = bridge.start();
  await bridge.stop();
  resolvePermission({ getTracks: () => [{ stop() { stopped++; } }], getAudioTracks: () => [] });
  await assert.rejects(starting, /cancelled/);
  assert.equal(stopped, 1);
  assert.equal(bridge.running, false);
});
