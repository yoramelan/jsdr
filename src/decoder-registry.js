import { MODULATIONS, SIGNAL_STATES, signalResult } from "./signal-model.js";

const API_VERSION = "1.0.0";
const semver = value => typeof value === "string" && /^\d+\.\d+\.\d+$/.test(value);
const major = value => Number(value.split(".")[0]);

export class DecoderRegistry {
  #decoders = new Map();
  register(decoder) {
    if (!decoder || typeof decoder.id !== "string" || !/^[a-z0-9][a-z0-9._-]*$/.test(decoder.id)) throw new TypeError("Decoder requires a valid id");
    if (!semver(decoder.version) || !semver(decoder.apiVersion)) throw new TypeError("Decoder and API versions must be semantic versions");
    if (major(decoder.apiVersion) !== major(API_VERSION)) throw new RangeError(`Decoder API ${decoder.apiVersion} is incompatible with ${API_VERSION}`);
    if (!MODULATIONS.includes(decoder.modulation) || decoder.modulation === "unknown") throw new RangeError("Decoder must declare a supported modulation");
    if (typeof decoder.decode !== "function") throw new TypeError("Decoder requires decode(signal, options)");
    if (this.#decoders.has(decoder.id)) throw new Error(`Decoder already registered: ${decoder.id}`);
    const entry = { decoder: Object.freeze({ ...decoder }), enabled: true, runs: 0, failures: 0 };
    this.#decoders.set(decoder.id, entry);
    return decoder.id;
  }
  unregister(id) { return this.#decoders.delete(id); }
  setEnabled(id, enabled) {
    const entry = this.#decoders.get(id);
    if (!entry) throw new Error(`Unknown decoder: ${id}`);
    entry.enabled = Boolean(enabled);
  }
  discover({ modulation = null } = {}) {
    return [...this.#decoders.values()].filter(e => e.enabled && (!modulation || e.decoder.modulation === modulation))
      .map(({ decoder, runs, failures }) => ({ id: decoder.id, name: decoder.name ?? decoder.id,
        version: decoder.version, apiVersion: decoder.apiVersion, modulation: decoder.modulation,
        capabilities: [...(decoder.capabilities ?? [])], runs, failures }));
  }
  async decode(id, signal, options = {}) {
    const entry = this.#decoders.get(id);
    if (!entry || !entry.enabled) return signalResult("unsupported", { decoderId: id, reason: "Decoder is unavailable or disabled" });
    if (signal?.metadata?.encrypted === true) return signalResult("encrypted", { decoderId: id, reason: "Input metadata explicitly marks this signal as encrypted; no decryption is attempted" });
    if (signal?.metadata?.corrupt === true) return signalResult("corrupt", { decoderId: id, reason: "Input metadata marks this signal as corrupt" });
    try {
      const result = await entry.decoder.decode(signal, options);
      if (!result || !SIGNAL_STATES.includes(result.state)) throw new TypeError("Decoder returned an invalid signal state");
      if (result.state === "decoded" && result.confidence === undefined) throw new TypeError("Decoded results must include confidence");
      if (result.confidence !== undefined && (!Number.isFinite(result.confidence) || result.confidence < 0 || result.confidence > 1)) throw new RangeError("Decoder confidence must be in [0,1]");
      entry.runs++;
      return Object.freeze({ decoderId: id, decoderVersion: entry.decoder.version, ...result });
    } catch (error) {
      entry.failures++;
      return signalResult("corrupt", { decoderId: id, reason: String(error?.message ?? error) });
    }
  }
  listAll() { return [...this.#decoders.values()].map(({ decoder, enabled, runs, failures }) => ({ id: decoder.id, modulation: decoder.modulation, enabled, version: decoder.version, runs, failures })); }
}

export const DECODER_API_VERSION = API_VERSION;
