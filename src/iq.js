function validateSampleRate(sampleRate) {
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) throw new RangeError("Sample rate must be a positive number");
}

export function parseIqText(text, { sampleRate = 48000 } = {}) {
  validateSampleRate(sampleRate);
  const rows = text.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith("#"));
  const i = [], q = [];
  for (let lineNo = 0; lineNo < rows.length; lineNo++) {
    const parts = rows[lineNo].split(/[\s,;]+/).filter(Boolean);
    if (parts.length < 2) throw new SyntaxError(`Invalid IQ pair on data row ${lineNo + 1}`);
    const iv = Number(parts[0]), qv = Number(parts[1]);
    if (!Number.isFinite(iv) || !Number.isFinite(qv)) throw new SyntaxError(`Non-numeric IQ value on data row ${lineNo + 1}`);
    i.push(iv); q.push(qv);
  }
  if (!i.length) throw new SyntaxError("No IQ samples found");
  return { i: Float64Array.from(i), q: Float64Array.from(q), sampleRate, format: "text-pairs" };
}

export function parseIqBinary(buffer, { sampleRate = 48000, format = "float32le" } = {}) {
  validateSampleRate(sampleRate);
  if (!(buffer instanceof ArrayBuffer)) throw new TypeError("Expected an ArrayBuffer");
  const widths = { float32le: 4, int16le: 2 };
  const width = widths[format];
  if (!width) throw new RangeError("Unsupported IQ binary format");
  if (buffer.byteLength === 0 || buffer.byteLength % (width * 2) !== 0) {
    throw new RangeError("Binary IQ file must contain complete interleaved I/Q pairs");
  }
  const view = new DataView(buffer);
  const count = buffer.byteLength / (width * 2);
  const i = new Float64Array(count), q = new Float64Array(count);
  for (let n = 0; n < count; n++) {
    if (format === "float32le") {
      i[n] = view.getFloat32(n * 8, true);
      q[n] = view.getFloat32(n * 8 + 4, true);
    } else {
      i[n] = view.getInt16(n * 4, true) / 32768;
      q[n] = view.getInt16(n * 4 + 2, true) / 32768;
    }
    if (!Number.isFinite(i[n]) || !Number.isFinite(q[n])) throw new RangeError(`Invalid sample at pair ${n}`);
  }
  return { i, q, sampleRate, format };
}

export async function readIqFile(file, options = {}) {
  if (!file || typeof file.arrayBuffer !== "function" || typeof file.name !== "string") throw new TypeError("Expected a browser File");
  const ext = file.name.toLowerCase().split(".").pop();
  if (["csv", "txt", "iq"].includes(ext)) return parseIqText(await file.text(), options);
  return parseIqBinary(await file.arrayBuffer(), options);
}
