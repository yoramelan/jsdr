import { StreamingInputPipeline } from "./browser-input.js";

let pipeline = null;
let generation = 0;
self.onmessage = event => {
  const message = event.data ?? {};
  if (message.type === "init") {
    generation = message.generation;
    pipeline = new StreamingInputPipeline(message.sampleRate, { ...message.options, mode: "audio-baseband" });
    pipeline.start();
    self.postMessage({ type: "ready", generation });
  } else if (message.type === "reset") {
    generation = message.generation;
    pipeline?.reset();
    if (pipeline) pipeline.start();
    self.postMessage({ type: "reset", generation });
  } else if (message.type === "stop") {
    pipeline?.stop();
    pipeline = null;
    self.postMessage({ type: "stopped", generation });
  } else if (message.type === "block" && pipeline && message.generation === generation) {
    const started = performance.now();
    const samples = new Float32Array(message.buffer);
    const i = Float64Array.from(samples);
    const q = new Float64Array(samples.length);
    const result = pipeline.push(i, q);
    const processingMs = performance.now() - started;
    self.postMessage({ type: "result", generation, sequence: message.sequence, frames: result.frames,
      metrics: result, processingMs });
  }
};
