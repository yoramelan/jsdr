export const SIGNAL_STATES = Object.freeze(["ready", "decoded", "unsupported", "encrypted", "corrupt", "insufficient-data"]);
export const MODULATIONS = Object.freeze(["unknown", "AM", "FM", "SSB", "CW", "2FSK", "4FSK", "BPSK", "QPSK", "8PSK", "OFDM"]);
const typed = value => ArrayBuffer.isView(value) && !(value instanceof DataView) && typeof value.length === "number";

export function createSignal(input) {
  if (!input || !typed(input.i) || !typed(input.q)) throw new TypeError("Signal requires numeric I and Q sample vectors");
  if (input.i.length !== input.q.length) throw new RangeError("Signal I/Q vectors must have equal lengths");
  if (!Number.isFinite(input.sampleRate) || input.sampleRate <= 0) throw new RangeError("Signal sampleRate must be positive");
  if (!Number.isSafeInteger(input.i.length) || input.i.length === 0) throw new RangeError("Signal must contain at least one sample");
  for (let n = 0; n < input.i.length; n++) if (!Number.isFinite(input.i[n]) || !Number.isFinite(input.q[n])) throw new RangeError(`Signal contains a non-finite sample at ${n}`);
  const centerFrequencyHz = input.centerFrequencyHz ?? null;
  if (centerFrequencyHz !== null && (!Number.isFinite(centerFrequencyHz) || centerFrequencyHz < 0)) throw new RangeError("centerFrequencyHz must be non-negative");
  return Object.freeze({
    schema: "aurora.signal/1.0", i: input.i, q: input.q, sampleRate: input.sampleRate,
    centerFrequencyHz, source: String(input.source ?? "unknown"),
    timestamp: input.timestamp ?? null, metadata: Object.freeze({ ...(input.metadata ?? {}) })
  });
}

export function signalResult(state, details = {}) {
  if (!SIGNAL_STATES.includes(state)) throw new RangeError(`Invalid signal state: ${state}`);
  const confidence = details.confidence ?? null;
  if (confidence !== null && (!Number.isFinite(confidence) || confidence < 0 || confidence > 1)) throw new RangeError("confidence must be between 0 and 1");
  return Object.freeze({ state, confidence, ...details });
}
