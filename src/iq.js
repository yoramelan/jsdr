const DEFAULT_MAX_SAMPLES = 8_000_000;
const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;

function validateOptions(sampleRate, maxSamples) {
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) throw new RangeError("Sample rate must be a positive number");
  if (!Number.isSafeInteger(maxSamples) || maxSamples < 1) throw new RangeError("maxSamples must be a positive safe integer");
}

export function parseIqText(text, { sampleRate = 48000, maxSamples = DEFAULT_MAX_SAMPLES } = {}) {
  validateOptions(sampleRate, maxSamples);
  if (typeof text !== "string") throw new TypeError("IQ text input must be a string");
  const rows = text.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith("#"));
  if (!rows.length) throw new SyntaxError("No IQ samples found");
  if (rows.length > maxSamples) throw new RangeError(`IQ text exceeds the ${maxSamples} sample limit`);
  const i = new Float64Array(rows.length), q = new Float64Array(rows.length);
  for (let lineNo = 0; lineNo < rows.length; lineNo++) {
    const parts = rows[lineNo].split(/[\s,;]+/).filter(Boolean);
    if (parts.length !== 2) throw new SyntaxError(`Expected exactly two IQ values on data row ${lineNo + 1}`);
    const iv = Number(parts[0]), qv = Number(parts[1]);
    if (!Number.isFinite(iv) || !Number.isFinite(qv)) throw new SyntaxError(`Non-numeric IQ value on data row ${lineNo + 1}`);
    i[lineNo] = iv; q[lineNo] = qv;
  }
  return { i, q, sampleRate, format: "text-pairs" };
}

export function parseIqBinary(buffer, { sampleRate = 48000, format = "float32le", maxSamples = DEFAULT_MAX_SAMPLES } = {}) {
  validateOptions(sampleRate, maxSamples);
  if (!(buffer instanceof ArrayBuffer)) throw new TypeError("Expected an ArrayBuffer");
  const widths = { float32le: 4, int16le: 2, uint8: 1 };
  const width = widths[format];
  if (!width) throw new RangeError("Unsupported IQ binary format");
  if (buffer.byteLength === 0 || buffer.byteLength % (width * 2) !== 0) {
    throw new RangeError("Binary IQ file must contain complete interleaved I/Q pairs");
  }
  const count = buffer.byteLength / (width * 2);
  if (count > maxSamples) throw new RangeError(`Binary IQ exceeds the ${maxSamples} sample limit`);
  const view = new DataView(buffer), i = new Float64Array(count), q = new Float64Array(count);
  for (let n = 0; n < count; n++) {
    if (format === "float32le") {
      i[n] = view.getFloat32(n * 8, true); q[n] = view.getFloat32(n * 8 + 4, true);
    } else if (format === "int16le") {
      i[n] = view.getInt16(n * 4, true) / 32768; q[n] = view.getInt16(n * 4 + 2, true) / 32768;
    } else {
      i[n] = (view.getUint8(n * 2) - 127.5) / 127.5;
      q[n] = (view.getUint8(n * 2 + 1) - 127.5) / 127.5;
    }
    if (!Number.isFinite(i[n]) || !Number.isFinite(q[n])) throw new RangeError(`Invalid sample at pair ${n}`);
  }
  return { i, q, sampleRate, format };
}

export async function readIqFile(file, options = {}) {
  if (!file || typeof file.arrayBuffer !== "function" || typeof file.name !== "string") throw new TypeError("Expected a browser File");
  const ext = file.name.toLowerCase().split(".").pop();
  if (["csv", "txt", "iq"].includes(ext)) {
    if (typeof file.text !== "function") throw new TypeError("Text file input must provide text()");
    const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new RangeError("maxBytes must be a positive safe integer");
    if (Number.isFinite(file.size) && file.size > maxBytes) throw new RangeError(`IQ file exceeds the ${maxBytes} byte limit`);
    const text = await file.text();
    if (new TextEncoder().encode(text).byteLength > maxBytes) throw new RangeError(`IQ file exceeds the ${maxBytes} byte limit`);
    return parseIqText(text, options);
  }
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) throw new RangeError("maxBytes must be a positive safe integer");
  if (Number.isFinite(file.size) && file.size > maxBytes) throw new RangeError(`IQ file exceeds the ${maxBytes} byte limit`);
  const buffer = await file.arrayBuffer();
  if (buffer.byteLength > maxBytes) throw new RangeError(`IQ file exceeds the ${maxBytes} byte limit`);
  return parseIqBinary(buffer, options);
}
