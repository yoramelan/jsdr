const STATES = new Set(["idle", "connecting", "connected", "error", "closed"]);

export class ReceiverManager {
  #adapters = new Map();
  #active = null;
  #state = "idle";

  get state() { return this.#state; }
  get activeId() { return this.#active?.id ?? null; }

  register(adapter) {
    if (!adapter || typeof adapter.id !== "string" || !adapter.id || typeof adapter.connect !== "function" || typeof adapter.disconnect !== "function") {
      throw new TypeError("Adapter requires id, connect(), and disconnect()");
    }
    if (this.#adapters.has(adapter.id)) throw new Error(`Adapter already registered: ${adapter.id}`);
    this.#adapters.set(adapter.id, adapter);
  }

  list() { return [...this.#adapters.values()].map(({ id, label, kind }) => ({ id, label: label ?? id, kind: kind ?? "unknown" })); }

  async connect(id, options = {}) {
    const adapter = this.#adapters.get(id);
    if (!adapter) throw new Error(`Unknown receiver adapter: ${id}`);
    if (this.#active) await this.disconnect();
    this.#state = "connecting";
    try {
      const result = await adapter.connect(options);
      this.#active = adapter;
      this.#state = "connected";
      return result;
    } catch (error) {
      this.#state = "error";
      throw error;
    }
  }

  async disconnect() {
    if (this.#active) await this.#active.disconnect();
    this.#active = null;
    this.#state = "closed";
  }

  async read(count) {
    if (this.#state !== "connected" || typeof this.#active.read !== "function") throw new Error("Connected adapter does not provide sample reads");
    return this.#active.read(count);
  }

  static validState(state) { return STATES.has(state); }
}

export function createSyntheticAdapter() {
  let phase = 0;
  return {
    id: "synthetic-demo",
    label: "Synthetic IQ demo (not a radio receiver)",
    kind: "synthetic",
    async connect() { phase = 0; return { source: "synthetic", sampleRate: 48000 }; },
    async disconnect() {},
    async read(count = 1024) {
      if (!Number.isInteger(count) || count < 1 || count > 1_000_000) throw new RangeError("Invalid sample count");
      const i = new Float64Array(count), q = new Float64Array(count);
      for (let n = 0; n < count; n++, phase++) {
        const angle = 2 * Math.PI * 0.08 * phase;
        i[n] = Math.cos(angle); q[n] = Math.sin(angle);
      }
      return { i, q, sampleRate: 48000, format: "synthetic" };
    }
  };
}
