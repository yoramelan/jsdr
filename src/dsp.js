export function isPowerOfTwo(n) {
  return Number.isSafeInteger(n) && n > 0 && (BigInt(n) & BigInt(n - 1)) === 0n;
}

function validateVector(values, name) {
  if (!values || typeof values.length !== "number" || !Number.isSafeInteger(values.length)) {
    throw new TypeError(`${name} must be an array-like numeric vector`);
  }
  for (let n = 0; n < values.length; n++) {
    if (!Number.isFinite(values[n])) throw new RangeError(`${name} contains a non-finite value at index ${n}`);
  }
}

export function fft(realInput, imagInput) {
  validateVector(realInput, "Real input");
  if (imagInput === undefined) imagInput = new Float64Array(realInput.length);
  validateVector(imagInput, "Imaginary input");
  const n = realInput.length;
  if (!isPowerOfTwo(n)) throw new RangeError("FFT length must be a positive power of two");
  if (imagInput.length !== n) throw new RangeError("Real and imaginary arrays must have equal lengths");
  const re = Float64Array.from(realInput), im = Float64Array.from(imagInput);

  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let size = 2; size <= n; size *= 2) {
    const half = size / 2, angle = -2 * Math.PI / size;
    const stepRe = Math.cos(angle), stepIm = Math.sin(angle);
    for (let start = 0; start < n; start += size) {
      let wr = 1, wi = 0;
      for (let k = 0; k < half; k++) {
        const even = start + k, odd = even + half;
        const tr = wr * re[odd] - wi * im[odd], ti = wr * im[odd] + wi * re[odd];
        re[odd] = re[even] - tr; im[odd] = im[even] - ti;
        re[even] += tr; im[even] += ti;
        const nextWr = wr * stepRe - wi * stepIm;
        wi = wr * stepIm + wi * stepRe; wr = nextWr;
      }
    }
  }
  return { real: re, imag: im };
}

export function windowCoefficients(length, type = "hann") {
  if (!Number.isSafeInteger(length) || length < 1) throw new RangeError("Window length must be a positive integer");
  if (type !== "hann" && type !== "rect") throw new RangeError("Window must be 'hann' or 'rect'");
  const values = new Float64Array(length);
  for (let n = 0; n < length; n++) {
    values[n] = type === "hann" && length > 1 ? 0.5 - 0.5 * Math.cos(2 * Math.PI * n / (length - 1)) : 1;
  }
  return values;
}

export function spectrum(iq, sampleRate, { window = "hann" } = {}) {
  if (!iq || !iq.i || !iq.q) throw new TypeError("IQ data must contain I and Q arrays");
  validateVector(iq.i, "I samples"); validateVector(iq.q, "Q samples");
  if (iq.i.length !== iq.q.length) throw new RangeError("I and Q arrays must have equal lengths");
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) throw new RangeError("Sample rate must be positive");
  const n = iq.i.length;
  if (!isPowerOfTwo(n)) throw new RangeError("Spectrum length must be a power of two");

  const weights = windowCoefficients(n, window);
  let sumW = 0, sumW2 = 0;
  const re = new Float64Array(n), im = new Float64Array(n);
  for (let k = 0; k < n; k++) {
    const w = weights[k];
    sumW += w; sumW2 += w * w;
    re[k] = iq.i[k] * w; im[k] = iq.q[k] * w;
  }
  if (sumW === 0 || sumW2 === 0) throw new RangeError("Window has zero energy");
  const transformed = fft(re, im);
  const amplitudeDbfs = new Float64Array(n), powerDbfs = new Float64Array(n);
  const psdDbfsPerHz = new Float64Array(n), frequencies = new Float64Array(n);
  const coherentGain = sumW / n;
  const enbwBins = n * sumW2 / (sumW * sumW);
  const enbwHz = enbwBins * sampleRate / n;
  const binWidthHz = sampleRate / n;

  for (let k = 0; k < n; k++) {
    const source = (k + n / 2) % n;
    const power = transformed.real[source] ** 2 + transformed.imag[source] ** 2;
    const tonePower = power / (sumW * sumW);
    const psd = power / (sampleRate * sumW2);
    powerDbfs[k] = 10 * Math.log10(Math.max(tonePower, 1e-30));
    amplitudeDbfs[k] = 10 * Math.log10(Math.max(tonePower, 1e-30));
    psdDbfsPerHz[k] = 10 * Math.log10(Math.max(psd, 1e-30));
    frequencies[k] = (k - n / 2) * binWidthHz;
  }
  return {
    frequencies, amplitudeDbfs, powerDbfs, psdDbfsPerHz,
    powerDb: powerDbfs,
    fftSize: n, sampleRate, binWidthHz, window,
    coherentGain, enbwBins, enbwHz,
    windowSum: sumW, windowPowerSum: sumW2
  };
}

/**
 * Process a long in-memory IQ capture in bounded FFT frames.
 * Only complete frames are emitted; the final incomplete tail is deliberately dropped.
 */
export function* processIqChunks(iq, sampleRate, { chunkSize = 4096, hopSize = chunkSize, window = "hann" } = {}) {
  if (!iq || !iq.i || !iq.q) throw new TypeError("IQ data must contain I and Q arrays");
  validateVector(iq.i, "I samples"); validateVector(iq.q, "Q samples");
  if (iq.i.length !== iq.q.length) throw new RangeError("I and Q arrays must have equal lengths");
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) throw new RangeError("Sample rate must be positive");
  if (!isPowerOfTwo(chunkSize)) throw new RangeError("chunkSize must be a power of two");
  if (!Number.isSafeInteger(hopSize) || hopSize < 1 || hopSize > chunkSize) throw new RangeError("hopSize must be an integer from 1 through chunkSize");
  // Validate the window before iteration, including captures too short to produce a frame.
  windowCoefficients(chunkSize, window);
  for (let startSample = 0; startSample + chunkSize <= iq.i.length; startSample += hopSize) {
    const i = iq.i.subarray ? iq.i.subarray(startSample, startSample + chunkSize) : iq.i.slice(startSample, startSample + chunkSize);
    const q = iq.q.subarray ? iq.q.subarray(startSample, startSample + chunkSize) : iq.q.slice(startSample, startSample + chunkSize);
    yield {
      startSample,
      centerTimeSeconds: (startSample + chunkSize / 2) / sampleRate,
      spectrum: spectrum({ i, q }, sampleRate, { window })
    };
  }
}
