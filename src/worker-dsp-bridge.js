/** Bounded, ordered bridge to the optional DSP Web Worker. */
export class BoundedDspWorkerBridge {
  constructor(worker, { maxPendingBlocks = 4, onResult = () => {}, onError = () => {}, now = () => performance.now() } = {}) {
    if (!worker?.postMessage) throw new TypeError("A Worker-compatible instance is required");
    if (!Number.isSafeInteger(maxPendingBlocks) || maxPendingBlocks < 1) throw new RangeError("maxPendingBlocks must be positive");
    this.worker = worker;
    this.maxPendingBlocks = maxPendingBlocks;
    this.onResult = onResult;
    this.onError = onError;
    this.now = now;
    this.pending = new Map();
    this.completed = new Map();
    this.nextSequence = 0;
    this.nextDelivery = 0;
    this.generation = 1;
    this.closed = false;
    this.lastProcessingMs = 0;
    this.lastRoundTripMs = 0;
    this.maxObservedPending = 0;
    this._readyResolve = null;
    this._readyReject = null;
    this.ready = new Promise((resolve, reject) => { this._readyResolve = resolve; this._readyReject = reject; });
    worker.onmessage = event => this._handleMessage(event.data ?? {});
    worker.onerror = event => {
      const error = event.error ?? new Error(event.message ?? "DSP worker failed");
      this._readyReject?.(error);
      this.onError(error);
    };
  }
  initialize(sampleRate, options = {}) {
    this.worker.postMessage({ type: "init", generation: this.generation, sampleRate, options });
    return this.ready;
  }
  get pendingBlocks() { return this.pending.size + this.completed.size; }
  get canAccept() { return !this.closed && this.pendingBlocks < this.maxPendingBlocks; }
  push(samples) {
    if (!this.canAccept) return false;
    const sequence = this.nextSequence++;
    const copy = Float32Array.from(samples);
    this.pending.set(sequence, { submittedAt: this.now(), sampleCount: copy.length });
    this.maxObservedPending = Math.max(this.maxObservedPending, this.pendingBlocks);
    this.worker.postMessage({ type: "block", generation: this.generation, sequence, buffer: copy.buffer }, [copy.buffer]);
    return true;
  }
  _handleMessage(message) {
    if (this.closed || message.generation !== this.generation) return;
    if (message.type === "ready" || message.type === "reset") { this._readyResolve?.(true); return; }
    if (message.type !== "result") return;
    const record = this.pending.get(message.sequence);
    if (!record) return;
    this.pending.delete(message.sequence);
    this.completed.set(message.sequence, { ...message, roundTripMs: Math.max(0, this.now() - record.submittedAt), sampleCount: record.sampleCount });
    while (this.completed.has(this.nextDelivery)) {
      const result = this.completed.get(this.nextDelivery);
      this.completed.delete(this.nextDelivery++);
      this.lastProcessingMs = Number(result.processingMs) || 0;
      this.lastRoundTripMs = result.roundTripMs;
      this.onResult(result);
    }
  }
  snapshot() {
    return { pendingBlocks: this.pendingBlocks, maxPendingBlocks: this.maxPendingBlocks, maxObservedPending: this.maxObservedPending,
      processingLatencyMs: this.lastProcessingMs, roundTripLatencyMs: this.lastRoundTripMs, generation: this.generation };
  }
  reset() {
    if (this.closed) return;
    this.generation++;
    this.pending.clear(); this.completed.clear();
    this.nextSequence = this.nextDelivery = 0;
    this.lastProcessingMs = this.lastRoundTripMs = 0;
    this.worker.postMessage({ type: "reset", generation: this.generation });
  }
  stop() {
    if (this.closed) return;
    this.closed = true;
    this.pending.clear(); this.completed.clear();
    try { this.worker.postMessage({ type: "stop", generation: this.generation }); } catch {}
    this.worker.terminate?.();
    this._readyReject?.(new Error("DSP worker stopped"));
  }
}
