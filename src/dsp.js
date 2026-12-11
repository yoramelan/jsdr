export function isPowerOfTwo(n) {
  return Number.isInteger(n) && n > 0 && (n & (n - 1)) === 0;
}

export function fft(realInput, imagInput = new Float64Array(realInput.length)) {
  const n = realInput.length;
  if (!isPowerOfTwo(n)) throw new RangeError("FFT length must be a positive power of two");
  if (imagInput.length !== n) throw new RangeError("Real and imaginary arrays must have equal lengths");

  const re = Float64Array.from(realInput);
  const im = Float64Array.from(imagInput);

  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }

  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1;
    const angle = -2 * Math.PI / size;
    const stepRe = Math.cos(angle);
    const stepIm = Math.sin(angle);
    for (let start = 0; start < n; start += size) {
      let wr = 1, wi = 0;
      for (let k = 0; k < half; k++) {
        const even = start + k, odd = even + half;
        const tr = wr * re[odd] - wi * im[odd];
        const ti = wr * im[odd] + wi * re[odd];
        re[odd] = re[even] - tr;
        im[odd] = im[even] - ti;
        re[even] += tr;
        im[even] += ti;
        const nextWr = wr * stepRe - wi * stepIm;
        wi = wr * stepIm + wi * stepRe;
        wr = nextWr;
      }
    }
  }
  return { real: re, imag: im };
}

export function spectrum(iq, sampleRate, { window = "hann" } = {}) {
  if (!iq || !iq.i || !iq.q || iq.i.length !== iq.q.length) throw new TypeError("IQ data must contain equal I and Q arrays");
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) throw new RangeError("Sample rate must be positive");
  const n = iq.i.length;
  if (!isPowerOfTwo(n)) throw new RangeError("Spectrum length must be a power of two");

  const re = new Float64Array(n), im = new Float64Array(n);
  for (let k = 0; k < n; k++) {
    const w = window === "hann" ? (n === 1 ? 1 : 0.5 - 0.5 * Math.cos(2 * Math.PI * k / (n - 1))) : 1;
    re[k] = iq.i[k] * w;
    im[k] = iq.q[k] * w;
  }
  const transformed = fft(re, im);
  const bins = new Float64Array(n);
  const frequencies = new Float64Array(n);
  for (let k = 0; k < n; k++) {
    const shifted = (k + n / 2) % n;
    const source = (k + n / 2) % n;
    const power = transformed.real[source] ** 2 + transformed.imag[source] ** 2;
    bins[shifted] = 10 * Math.log10(Math.max(power / (n * n), 1e-20));
    frequencies[shifted] = (k - n / 2) * sampleRate / n;
  }
  return { frequencies, powerDb: bins, fftSize: n, sampleRate };
}
