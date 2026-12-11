import { AudioRingBuffer } from "./audio-ring.js";

class AuroraCaptureProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const capacity = options.processorOptions?.capacity ?? 16384;
    this.ring = new AudioRingBuffer(capacity);
    this.active = true;
    this.epoch = 0;
    this.port.onmessage = event => {
      const message = event.data ?? {};
      if (message.type === "pull") {
        const samples = this.ring.read(message.maxSamples ?? 2048);
        const snapshot = this.ring.snapshot();
        this.port.postMessage({ type: "samples", epoch: message.epoch ?? this.epoch, buffer: samples.buffer, bufferedSamples: snapshot.bufferedSamples,
          droppedSamples: snapshot.droppedSamples, totalWritten: snapshot.totalWritten, totalRead: snapshot.totalRead }, [samples.buffer]);
      } else if (message.type === "reset") {
        this.epoch = message.epoch ?? this.epoch + 1;
        this.ring.reset();
        this.port.postMessage({ type: "reset", epoch: this.epoch, droppedSamples: 0 });
      } else if (message.type === "stop") {
        this.active = false;
        this.port.postMessage({ type: "stopped" });
      }
    };
  }
  process(inputs) {
    if (!this.active) return false;
    const channel = inputs[0]?.[0];
    if (channel?.length) this.ring.write(channel);
    return true;
  }
}
registerProcessor("aurora-audio-capture", AuroraCaptureProcessor);
