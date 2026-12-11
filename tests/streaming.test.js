import test from "node:test";
import assert from "node:assert/strict";
import { SyntheticIqBlockSource, StreamingIqSession } from "../src/streaming.js";

test("synthetic IQ source preserves phase and absolute sample continuity across arbitrary blocks", () => {
  const rate = 48000, frequency = 1875, source = new SyntheticIqBlockSource(rate, { frequencyHz: frequency, amplitude: 0.6, phase: 0.23 });
  const a = source.nextBlock(7), b = source.nextBlock(19);
  const whole = new SyntheticIqBlockSource(rate, { frequencyHz: frequency, amplitude: 0.6, phase: 0.23 }).nextBlock(26);
  assert.equal(a.startSample, 0);
  assert.equal(b.startSample, 7);
  assert.deepEqual([...a.i, ...b.i], [...whole.i]);
  assert.deepEqual([...a.q, ...b.q], [...whole.q]);
  assert.equal(source.sampleIndex, 26);
  source.reset();
  assert.equal(source.sampleIndex, 0);
  assert.deepEqual(source.nextBlock(2).i, whole.i.slice(0, 2));
});

test("streaming session requires start and produces calibrated continuous spectrum frames", () => {
  const session = new StreamingIqSession(48000, { fftSize: 256, hopSize: 128, blockSize: 64, maxBufferedSamples: 512, maxFramesPerPush: 2, frequencyHz: 37 * 48000 / 256, amplitude: 0.5, window: "rect" });
  assert.throws(() => session.step(), /stopped/);
  session.start();
  let frames = [];
  for (let n = 0; n < 12; n++) frames.push(...session.step().frames);
  assert.ok(frames.length >= 5);
  assert.deepEqual(frames.slice(0, 4).map(frame => frame.startSample), [0, 128, 256, 384]);
  const peak = frames.at(-1).spectrum.powerDbfs.indexOf(Math.max(...frames.at(-1).spectrum.powerDbfs));
  assert.equal(frames.at(-1).spectrum.frequencies[peak], 37 * 48000 / 256);
  assert.ok(Math.abs(frames.at(-1).spectrum.powerDbfs[peak] - 20 * Math.log10(0.5)) < 1e-9);
  const metrics = session.snapshot();
  assert.equal(metrics.totalAcceptedSamples, 768);
  assert.equal(metrics.blocksGenerated, 12);
  assert.equal(metrics.framesEmitted, frames.length);
  assert.equal(metrics.running, true);
});

test("streaming session stop freezes progress and reset clears counters and sample numbering", () => {
  const session = new StreamingIqSession(48000, { fftSize: 64, hopSize: 32, blockSize: 32, maxBufferedSamples: 128 });
  session.start();
  session.step();
  const stopped = session.stop();
  assert.equal(stopped.running, false);
  assert.throws(() => session.step(), /stopped/);
  const reset = session.reset();
  assert.equal(reset.running, false);
  assert.equal(reset.totalAcceptedSamples, 0);
  assert.equal(reset.framesEmitted, 0);
  assert.equal(reset.bufferedSamples, 0);
  assert.equal(reset.blocksGenerated, 0);
  assert.equal(reset.backpressureEvents, 0);
  session.start();
  const first = session.step();
  assert.equal(first.blockStartSample, 0);
});

test("streaming session reports bounded buffer and backpressure under constrained frame quotas", () => {
  const session = new StreamingIqSession(48000, { fftSize: 64, hopSize: 8, blockSize: 1024, maxBufferedSamples: 128, maxFramesPerPush: 1 });
  session.start();
  for (let n = 0; n < 4; n++) {
    const metrics = session.step();
    assert.ok(metrics.bufferedSamples <= metrics.bufferCapacity);
    assert.ok(metrics.totalAcceptedSamples <= (n + 1) * 1024);
  }
  assert.equal(session.snapshot().totalAcceptedSamples, 4096);
  assert.ok(session.snapshot().framesEmitted > 0);
});

test("synthetic source and streaming session reject invalid configuration", () => {
  assert.throws(() => new SyntheticIqBlockSource(0), /Sample rate/);
  assert.throws(() => new SyntheticIqBlockSource(100, { frequencyHz: 50 }), /Nyquist/);
  assert.throws(() => new SyntheticIqBlockSource(100, { amplitude: 1.1 }), /Amplitude/);
  assert.throws(() => new SyntheticIqBlockSource(100).nextBlock(0), /Block length/);
  assert.throws(() => new StreamingIqSession(48000, { blockSize: 0 }), /blockSize/);
});
