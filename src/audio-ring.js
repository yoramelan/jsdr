/** Fixed-capacity mono audio ring. New samples are rejected, never overwrite unread data. */
export class AudioRingBuffer {
  constructor(capacity = 16384) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) throw new RangeError("capacity must be a positive integer");
    this.capacity = capacity;
    this.buffer = new Float32Array(capacity);
    this.readIndex = 0;
    this.writeIndex = 0;
    this.length = 0;
    this.droppedSamples = 0;
    this.totalWritten = 0;
    this.totalRead = 0;
  }
  write(input) {
    let accepted = 0;
    for (let n = 0; n < input.length; n++) {
      if (this.length === this.capacity) { this.droppedSamples++; continue; }
      this.buffer[this.writeIndex] = input[n];
      this.writeIndex = (this.writeIndex + 1) % this.capacity;
      this.length++; accepted++; this.totalWritten++;
    }
    return { acceptedSamples: accepted, droppedSamples: input.length - accepted, bufferedSamples: this.length, totalDroppedSamples: this.droppedSamples };
  }
  read(maxSamples) {
    if (!Number.isSafeInteger(maxSamples) || maxSamples < 1) throw new RangeError("maxSamples must be a positive integer");
    const count = Math.min(maxSamples, this.length), output = new Float32Array(count);
    for (let n = 0; n < count; n++) {
      output[n] = this.buffer[this.readIndex];
      this.readIndex = (this.readIndex + 1) % this.capacity;
    }
    this.length -= count; this.totalRead += count;
    return output;
  }
  reset() {
    this.readIndex = this.writeIndex = this.length = 0;
    this.droppedSamples = this.totalWritten = this.totalRead = 0;
  }
  snapshot() {
    return { capacity: this.capacity, bufferedSamples: this.length, droppedSamples: this.droppedSamples, totalWritten: this.totalWritten, totalRead: this.totalRead };
  }
}
