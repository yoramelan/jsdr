import { createSignal, MODULATIONS, signalResult } from "./signal-model.js";

const clamp01 = n => Math.max(0, Math.min(1, n));
const mean = a => a.length ? a.reduce((s, v) => s + v, 0) / a.length : 0;
const variance = (a, m = mean(a)) => a.length ? mean(a.map(v => (v - m) ** 2)) : 0;

/** Heuristic modulation screening, not protocol identification. Returns ranked hypotheses and evidence. */
export function recognizeModulation(input, { minimumConfidence = 0.35 } = {}) {
  const signal = input?.schema === "aurora.signal/1.0" ? input : createSignal(input);
  if (!Number.isFinite(minimumConfidence) || minimumConfidence < 0 || minimumConfidence > 1) throw new RangeError("minimumConfidence must be in [0,1]");
  const n = signal.i.length;
  if (n < 32) return signalResult("insufficient-data", { modulation: "unknown", candidates: [], reason: "At least 32 complex samples are required", sampleCount: n });
  const amplitude = new Array(n), phaseStep = new Array(n - 1);
  let prev = Math.atan2(signal.q[0], signal.i[0]);
  for (let k = 0; k < n; k++) {
    amplitude[k] = Math.hypot(signal.i[k], signal.q[k]);
    if (k) {
      const phase = Math.atan2(signal.q[k], signal.i[k]);
      let d = phase - prev;
      while (d > Math.PI) d -= 2 * Math.PI;
      while (d < -Math.PI) d += 2 * Math.PI;
      phaseStep[k - 1] = d;
      prev = phase;
    }
  }
  const ampMean = mean(amplitude), ampCv = ampMean > 1e-12 ? Math.sqrt(variance(amplitude, ampMean)) / ampMean : 0;
  const stepMean = mean(phaseStep), stepStd = Math.sqrt(variance(phaseStep, stepMean));
  const phaseCoherence = Math.hypot(mean(phaseStep.map(Math.cos)), mean(phaseStep.map(Math.sin)));
  const sorted = [...phaseStep].sort((a,b)=>a-b);
  const q1 = sorted[Math.floor(sorted.length * .25)], q3 = sorted[Math.floor(sorted.length * .75)];
  const freqSpread = q3 - q1;
  const scores = [];
  const add = (modulation, score, evidence) => scores.push({ modulation, confidence: clamp01(score), evidence });
  add("AM", .25 + Math.min(.7, ampCv * 2.2), { amplitudeCoefficientOfVariation: ampCv });
  add("FM", .25 + Math.min(.7, stepStd * 1.8) * (1 - Math.min(.8, ampCv)), { phaseStepStdRadians: stepStd, amplitudeCoefficientOfVariation: ampCv });
  add("SSB", .2 + .25 * (1 - Math.min(1, ampCv)) + .15 * phaseCoherence, { note: "SSB requires spectral-sideband/context analysis; this is only a weak candidate" });
  add("CW", .2 + .2 * phaseCoherence, { note: "CW requires keyed-carrier timing analysis" });
  // Strong phase-step clusters are a useful but not sufficient discriminator for FSK.
  const sortedSteps = [...phaseStep].sort((a,b)=>a-b);
  const gaps = sortedSteps.slice(1).map((v,k)=>v-sortedSteps[k]).sort((a,b)=>b-a);
  const split = gaps[0] ?? 0;
  const splitIndex = sortedSteps.findIndex((v,k)=>k > 0 && v - sortedSteps[k-1] === split);
  if (splitIndex > 0) {
    const left = sortedSteps.slice(0,splitIndex), right = sortedSteps.slice(splitIndex);
    const separation = Math.abs(mean(left)-mean(right));
    add("2FSK", .2 + Math.min(.72, separation / (stepStd + 1e-9) * .28), { phaseStepClusterSeparation: separation });
  }
  const candidates = scores.sort((a,b)=>b.confidence-a.confidence);
  const best = candidates[0];
  const accepted = best && best.confidence >= minimumConfidence && ampMean > 1e-12;
  return signalResult("ready", {
    modulation: accepted ? best.modulation : "unknown",
    confidence: accepted ? best.confidence : best?.confidence ?? 0,
    candidates: candidates.slice(0, 5), sampleCount: n,
    evidence: { amplitudeCoefficientOfVariation: ampCv, phaseStepMeanRadians: stepMean, phaseStepStdRadians: stepStd, phaseCoherence, phaseStepIqrRadians: freqSpread },
    reason: accepted ? "Heuristic modulation hypothesis; not a protocol decode" : "No modulation hypothesis met the confidence threshold"
  });
}

export { MODULATIONS };
