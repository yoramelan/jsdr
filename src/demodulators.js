import { createSignal, signalResult } from "./signal-model.js";

const validate = input => input?.schema === "aurora.signal/1.0" ? input : createSignal(input);
const ensureSamples = (signal, minimum = 1) => signal.i.length >= minimum;
const normalize = values => {
  const peak = values.reduce((m,v)=>Math.max(m,Math.abs(v)),0);
  return peak > 0 ? Float32Array.from(values, v => v / peak) : new Float32Array(values.length);
};

/** AM envelope detector with DC removal. Returns normalized real audio. */
export function demodulateAM(input, { removeDc = true } = {}) {
  const s = validate(input);
  if (!ensureSamples(s)) return signalResult("insufficient-data", { reason: "No samples" });
  const envelope = new Float64Array(s.i.length);
  let mean = 0;
  for (let n=0;n<envelope.length;n++) { envelope[n]=Math.hypot(s.i[n],s.q[n]); mean += envelope[n]; }
  mean /= envelope.length;
  if (removeDc) for (let n=0;n<envelope.length;n++) envelope[n]-=mean;
  return signalResult("decoded", { modulation:"AM", audio:normalize(envelope), sampleRate:s.sampleRate,
    confidence:0.98, method:"complex-envelope-detector", details:{ removedDc:removeDc, envelopeMean:mean } });
}

/** FM discriminator: unwrap phase differences and convert radians/sample to Hz. */
export function demodulateFM(input) {
  const s = validate(input);
  if (!ensureSamples(s,2)) return signalResult("insufficient-data", { reason: "FM requires at least two samples" });
  const audio = new Float64Array(s.i.length-1);
  for (let n=1;n<s.i.length;n++) {
    const crossI=s.i[n]*s.i[n-1]+s.q[n]*s.q[n-1];
    const crossQ=s.q[n]*s.i[n-1]-s.i[n]*s.q[n-1];
    audio[n-1]=Math.atan2(crossQ,crossI)*s.sampleRate/(2*Math.PI);
  }
  return signalResult("decoded", { modulation:"FM", audio:normalize(audio), discriminatorHz:Float64Array.from(audio),
    sampleRate:s.sampleRate, confidence:0.99, method:"quadrature-phase-discriminator" });
}

/** SSB product detector; caller supplies a known BFO offset in Hz. */
export function demodulateSSB(input, { bfoHz = 0, sideband = "usb" } = {}) {
  const s=validate(input);
  if (!Number.isFinite(bfoHz) || !["usb","lsb"].includes(sideband)) throw new RangeError("SSB requires bfoHz and usb/lsb sideband");
  const sign=sideband==="usb"?1:-1, audio=new Float64Array(s.i.length);
  for(let n=0;n<audio.length;n++){const phase=2*Math.PI*bfoHz*n/s.sampleRate;audio[n]=s.i[n]*Math.cos(phase)+sign*s.q[n]*Math.sin(phase);}
  return signalResult("decoded",{modulation:"SSB",audio:normalize(audio),sampleRate:s.sampleRate,confidence:0.7,method:"complex-product-detector",details:{bfoHz,sideband}});
}

/** CW beat-frequency oscillator detector; requires an explicit tone offset. */
export function demodulateCW(input,{bfoHz=700}={}) {
  const s=validate(input);
  if(!Number.isFinite(bfoHz)||bfoHz<=0)throw new RangeError("CW BFO frequency must be positive");
  const audio=new Float64Array(s.i.length);
  for(let n=0;n<audio.length;n++){const phase=2*Math.PI*bfoHz*n/s.sampleRate;audio[n]=s.i[n]*Math.cos(phase)+s.q[n]*Math.sin(phase);}
  return signalResult("decoded",{modulation:"CW",audio:normalize(audio),sampleRate:s.sampleRate,confidence:0.65,method:"complex-beat-frequency-oscillator",details:{bfoHz}});
}

/** Non-coherent 2-FSK slicer; assumes known symbol rate and adequate frequency separation. */
export function demodulate2FSK(input,{samplesPerSymbol,thresholdHz=0}={}) {
  const s=validate(input);
  if(!Number.isSafeInteger(samplesPerSymbol)||samplesPerSymbol<1)throw new RangeError("samplesPerSymbol must be a positive integer");
  const disc=demodulateFM(s).discriminatorHz, bits=[];
  // The discriminator has N-1 phase differences for N samples. Permit the
  // final symbol's N-1 available differences rather than silently dropping it.
  for(let start=0;start<s.i.length;start+=samplesPerSymbol){
    const end=Math.min(start+samplesPerSymbol,disc.length);
    if(end<=start)break;
    let total=0;for(let k=start;k<end;k++)total+=disc[k];
    bits.push(total/(end-start)>=thresholdHz?1:0);
  }
  if(!bits.length)return signalResult("insufficient-data",{reason:"No complete FSK symbols"});
  return signalResult("decoded",{modulation:"2FSK",bits:Uint8Array.from(bits),symbolRate:s.sampleRate/samplesPerSymbol,confidence:0.75,method:"frequency-discriminator-symbol-slicer"});
}

/** Coherent BPSK/QPSK symbol slicers; caller supplies timing and carrier recovery. */
export function demodulatePSK(input,{samplesPerSymbol=1,order=2,phaseOffsetRadians=0}={}) {
  const s=validate(input);
  if(!Number.isSafeInteger(samplesPerSymbol)||samplesPerSymbol<1||![2,4].includes(order)||!Number.isFinite(phaseOffsetRadians))throw new RangeError("PSK requires samplesPerSymbol, order 2 or 4, and finite phase offset");
  const bits=[];
  for(let start=0;start+samplesPerSymbol<=s.i.length;start+=samplesPerSymbol){
    let re=0,im=0;for(let k=0;k<samplesPerSymbol;k++){re+=s.i[start+k];im+=s.q[start+k];}
    const phase=Math.atan2(im,re)-phaseOffsetRadians;
    if(order===2)bits.push(Math.cos(phase)>=0?0:1);
    else {let symbol=Math.round(((phase%(2*Math.PI))+2*Math.PI)%(2*Math.PI)/(Math.PI/2))%4;bits.push((symbol>>1)&1,symbol&1);}
  }
  return signalResult("decoded",{modulation:order===2?"BPSK":"QPSK",bits:Uint8Array.from(bits),symbolRate:s.sampleRate/samplesPerSymbol,confidence:0.72,method:"coherent-symbol-slicer",details:{requiresExternalTimingAndCarrierRecovery:true}});
}

/** Configured OFDM FFT symbol demapper; synchronization/equalization/FEC are intentionally external. */
export function demodulateOFDMSymbol(input,{fftSize,cyclicPrefix=0,activeBins,order=2}={}) {
  const s=validate(input);
  if(!Number.isSafeInteger(fftSize)||fftSize<2||(fftSize&(fftSize-1))!==0||!Number.isSafeInteger(cyclicPrefix)||cyclicPrefix<0||cyclicPrefix>=fftSize||![2,4].includes(order))throw new RangeError("Invalid OFDM symbol configuration");
  if(s.i.length<fftSize+cyclicPrefix)return signalResult("insufficient-data",{reason:"Incomplete OFDM symbol"});
  const start=cyclicPrefix,re=new Float64Array(fftSize),im=new Float64Array(fftSize);
  for(let n=0;n<fftSize;n++){re[n]=s.i[start+n];im[n]=s.q[start+n];}
  // In-place radix-2 FFT, kept local to avoid exposing unvalidated input arrays.
  for(let n=1,j=0;n<fftSize;n++){let bit=fftSize>>1;for(;j&bit;bit>>=1)j^=bit;j^=bit;if(n<j){[re[n],re[j]]=[re[j],re[n]];[im[n],im[j]]=[im[j],im[n]];}}
  for(let size=2;size<=fftSize;size*=2){const h=size/2;for(let base=0;base<fftSize;base+=size)for(let k=0;k<h;k++){const a=-2*Math.PI*k/size,wr=Math.cos(a),wi=Math.sin(a),o=base+k+h,e=base+k,tr=wr*re[o]-wi*im[o],ti=wr*im[o]+wi*re[o];re[o]=re[e]-tr;im[o]=im[e]-ti;re[e]+=tr;im[e]+=ti;}}
  const bins=activeBins??Array.from({length:fftSize},(_,n)=>n).filter(n=>n!==0);
  if(!Array.isArray(bins)||bins.some(k=>!Number.isSafeInteger(k)||k<0||k>=fftSize))throw new RangeError("activeBins contains an invalid FFT bin");
  const bits=[];
  for(const k of bins){const phase=Math.atan2(im[k],re[k]);if(order===2)bits.push(Math.cos(phase)>=0?0:1);else{const sym=Math.round(((phase%(2*Math.PI))+2*Math.PI)%(2*Math.PI)/(Math.PI/2))%4;bits.push((sym>>1)&1,sym&1);}}
  return signalResult("decoded",{modulation:"OFDM",bits:Uint8Array.from(bits),confidence:0.55,method:"configured-ofdm-symbol-demapper",details:{fftSize,cyclicPrefix,activeBins:bins.length,requiresSynchronizationEqualizationAndFec:true}});
}
