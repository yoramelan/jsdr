import { fft } from "./dsp.js";
import { createSignal, signalResult } from "./signal-model.js";
import { recognizeModulation } from "./modulation.js";

const clamp=(v,a,b)=>Math.max(a,Math.min(b,v));
const mean=a=>a.length?a.reduce((s,v)=>s+v,0)/a.length:0;
const median=a=>{if(!a.length)return 0;const x=[...a].sort((a,b)=>a-b);return x[Math.floor(x.length/2)];};
const nextPow2=n=>{let p=1;while(p<n)p*=2;return p;};
const powerOf2=n=>Number.isSafeInteger(n)&&n>0&&(n&(n-1))===0;

/** Welch-style, Hann-windowed averaged periodogram in linear power/sample. */
export function estimateSpectrum(input,{fftSize=1024,hopSize=Math.floor(fftSize/2)}={}){
  const s=input?.schema==="aurora.signal/1.0"?input:createSignal(input);
  if(!powerOf2(fftSize)||fftSize<64||fftSize>s.i.length)throw new RangeError("fftSize must be a power of two from 64 through the available sample count");
  if(!Number.isSafeInteger(hopSize)||hopSize<1||hopSize>fftSize)throw new RangeError("hopSize must be from 1 through fftSize");
  const window=Float64Array.from({length:fftSize},(_,n)=>.5-.5*Math.cos(2*Math.PI*n/(fftSize-1)));
  const sumW2=window.reduce((v,w)=>v+w*w,0),bins=new Float64Array(fftSize);
  let frames=0;
  for(let start=0;start+fftSize<=s.i.length;start+=hopSize){
    const re=new Float64Array(fftSize),im=new Float64Array(fftSize);
    for(let n=0;n<fftSize;n++){re[n]=s.i[start+n]*window[n];im[n]=s.q[start+n]*window[n];}
    const f=fft(re,im);
    for(let k=0;k<fftSize;k++)bins[k]+=(f.real[k]**2+f.imag[k]**2)/sumW2;
    frames++;
  }
  if(!frames)throw new RangeError("Not enough samples for one spectrum frame");
  const half=fftSize/2,frequency=new Float64Array(fftSize),power=new Float64Array(fftSize);
  for(let k=0;k<fftSize;k++){const source=(k+half)%fftSize;frequency[k]=(k-half)*s.sampleRate/fftSize;power[k]=bins[source]/frames;}
  return Object.freeze({frequency,power,binWidthHz:s.sampleRate/fftSize,fftSize,frames,sampleRate:s.sampleRate,centerFrequencyHz:s.centerFrequencyHz});
}

/** Detect spectral emissions against a robust median noise-floor estimate. */
export function detectSpectrum(spectrumData,{thresholdDb=8,minSnrDb=6,minBins=2,maxSignals=32}={}){
  const frequency=spectrumData.frequency;
  const power=spectrumData.power??Float64Array.from(spectrumData.powerDbfs??[],db=>10**(db/10));
  if(!frequency||!power||frequency.length!==power.length||frequency.length<8)throw new TypeError("Spectrum requires matching frequency and power arrays");
  if(!Number.isFinite(thresholdDb)||thresholdDb<0||!Number.isFinite(minSnrDb)||minSnrDb<0)throw new RangeError("Detection thresholds must be non-negative");
  if(!Number.isSafeInteger(minBins)||minBins<1||!Number.isSafeInteger(maxSignals)||maxSignals<1)throw new RangeError("minBins and maxSignals must be positive integers");
  const floor=Math.max(median(power),1e-30),threshold=floor*10**(thresholdDb/10),active=[];
  for(let k=1;k<power.length-1;k++)active.push(power[k]>=threshold);
  const groups=[];let start=-1;
  for(let k=0;k<active.length;k++){
    if(active[k]&&start<0)start=k+1;
    if((!active[k]||k===active.length-1)&&start>=0){
      const end=(active[k]&&k===active.length-1)?k+1:k;
      if(end-start+1>=minBins){
        let sum=0,weighted=0,peak=0;
        for(let bin=start;bin<=end;bin++){const p=power[bin];sum+=p;weighted+=p*frequency[bin];peak=Math.max(peak,p);}
        const avg=sum/(end-start+1),snrDb=10*Math.log10(avg/floor);
        if(snrDb>=minSnrDb)groups.push({startBin:start,endBin:end,centerOffsetHz:weighted/(sum||1),bandwidthHz:(end-start+1)*(spectrumData.binWidthHz??Math.abs(frequency[1]-frequency[0])),peakPower:peak,meanPower:avg,snrDb,confidence:clamp(1-Math.exp(-snrDb/12),0,.999)});
      }
      start=-1;
    }
  }
  groups.sort((x,y)=>y.snrDb-x.snrDb);
  return Object.freeze({noiseFloorPower:floor,noiseFloorDb:10*Math.log10(floor),signals:groups.slice(0,maxSignals).map((g,index)=>Object.freeze({...g,id:`emission-${index+1}`,centerFrequencyHz:spectrumData.centerFrequencyHz==null?null:spectrumData.centerFrequencyHz+g.centerOffsetHz})),spectrum:spectrumData});
}
export function detectSignals(input,options={}){
  const spec=estimateSpectrum(input,{fftSize:options.fftSize??1024,hopSize:options.hopSize??Math.floor((options.fftSize??1024)/2)});
  return detectSpectrum(spec,options);
}

/** Cyclic autocorrelation estimate at a requested cycle frequency and sample lag. */
export function cyclicAutocorrelation(input,{alphaHz,lagSamples=1,component="power"}={}){
  const s=input?.schema==="aurora.signal/1.0"?input:createSignal(input);
  if(!Number.isFinite(alphaHz)||Math.abs(alphaHz)>s.sampleRate/2)throw new RangeError("alphaHz must lie within +/- Nyquist");
  if(!Number.isSafeInteger(lagSamples)||lagSamples<0||lagSamples>=s.i.length/2)throw new RangeError("lagSamples is out of range");
  if(!["power","complex"].includes(component))throw new RangeError("component must be power or complex");
  const n=s.i.length-lagSamples,meanPower=mean(Array.from({length:s.i.length},(_,k)=>s.i[k]**2+s.q[k]**2));
  if(component==="power"){
    const p=new Float64Array(s.i.length);for(let k=0;k<p.length;k++)p[k]=s.i[k]**2+s.q[k]**2;
    const mu=mean(p);let re=0,im=0,energy=0;
    for(let k=0;k<n;k++){const a=p[k]-mu,b=p[k+lagSamples]-mu,phase=-2*Math.PI*alphaHz*k/s.sampleRate;const v=a*b;re+=v*Math.cos(phase);im+=v*Math.sin(phase);energy+=Math.abs(a*b);}
    const denom=Math.max(energy,1e-30);
    return Object.freeze({alphaHz,lagSamples,component,real:re/n,imag:im/n,magnitude:Math.hypot(re,im)/n,coherence:clamp(Math.hypot(re,im)/denom,0,1),sampleCount:n});
  }
  let re=0,im=0,energy=0;
  for(let k=0;k<n;k++){
    const ar=s.i[k+lagSamples],ai=s.q[k+lagSamples],br=s.i[k],bi=s.q[k];
    const vr=ar*br+ai*bi,vi=ai*br-ar*bi,phase=-2*Math.PI*alphaHz*k/s.sampleRate;
    re+=vr*Math.cos(phase)-vi*Math.sin(phase);im+=vr*Math.sin(phase)+vi*Math.cos(phase);energy+=Math.hypot(vr,vi);
  }
  const denom=Math.max(energy,1e-30);
  return Object.freeze({alphaHz,lagSamples,component,real:re/n,imag:im/n,magnitude:Math.hypot(re,im)/n,coherence:clamp(Math.hypot(re,im)/denom,0,1),sampleCount:n,meanPower});
}

/** Estimate SCF slices by Fourier-transforming cyclic autocorrelation over symmetric lags. */
export function spectralCorrelation(input,{alphaHz,maxLag=32}={}){
  const s=input?.schema==="aurora.signal/1.0"?input:createSignal(input);
  if(!Number.isFinite(alphaHz)||Math.abs(alphaHz)>s.sampleRate/2)throw new RangeError("alphaHz must lie within +/- Nyquist");
  if(!Number.isSafeInteger(maxLag)||maxLag<2||2*maxLag+1>s.i.length)throw new RangeError("maxLag is out of range");
  const length=nextPow2(2*maxLag+1),re=new Float64Array(length),im=new Float64Array(length);
  for(let tau=-maxLag;tau<=maxLag;tau++){
    let rr=0,ii=0,count=0;
    for(let n=maxLag;n<s.i.length-maxLag;n++){
      const a=n+tau,b=n-tau,phase=-2*Math.PI*alphaHz*n/s.sampleRate;
      const vr=s.i[a]*s.i[b]+s.q[a]*s.q[b],vi=s.q[a]*s.i[b]-s.i[a]*s.q[b];
      rr+=vr*Math.cos(phase)-vi*Math.sin(phase);ii+=vr*Math.sin(phase)+vi*Math.cos(phase);count++;
    }
    const w=.5+.5*Math.cos(Math.PI*tau/(maxLag+1)),idx=tau+maxLag;
    re[idx]=(rr/count)*w;im[idx]=(ii/count)*w;
  }
  const transformed=fft(re,im),frequency=new Float64Array(length),magnitude=new Float64Array(length);
  for(let k=0;k<length;k++){const src=(k+length/2)%length;frequency[k]=(k-length/2)*s.sampleRate/length;magnitude[k]=Math.hypot(transformed.real[src],transformed.imag[src]);}
  const peak=Math.max(...magnitude),meanMag=mean(magnitude);
  return Object.freeze({alphaHz,frequency,magnitude,peak,peakToMean:peak/Math.max(meanMag,1e-30),maxLag});
}

/** Carrier estimate from mean phase increment, with coherence as a quality indicator. */
export function estimateCarrier(input){
  const s=input?.schema==="aurora.signal/1.0"?input:createSignal(input);
  let re=0,im=0,weight=0;
  for(let n=1;n<s.i.length;n++){const a=s.i[n]*s.i[n-1]+s.q[n]*s.q[n-1],b=s.q[n]*s.i[n-1]-s.i[n]*s.q[n-1],w=Math.hypot(a,b);re+=a;im+=b;weight+=w;}
  const phase=Math.atan2(im,re),coherence=Math.hypot(re,im)/Math.max(weight,1e-30);
  return Object.freeze({offsetHz:phase*s.sampleRate/(2*Math.PI),phaseRadiansPerSample:phase,coherence:clamp(coherence,0,1)});
}

/** Envelope periodicity provides a conservative symbol-clock candidate, not proof of symbol rate. */
export function estimateSymbolRate(input,{minRateHz=10,maxRateHz=input.sampleRate/4}={}){
  const s=input?.schema==="aurora.signal/1.0"?input:createSignal(input),n=Math.min(4096,2**Math.floor(Math.log2(s.i.length)));
  if(n<64)return Object.freeze({symbolRateHz:null,confidence:0,reason:"Insufficient samples"});
  if(!Number.isFinite(minRateHz)||!Number.isFinite(maxRateHz)||minRateHz<=0||maxRateHz<=minRateHz)throw new RangeError("Invalid symbol-rate search range");
  const re=new Float64Array(n),im=new Float64Array(n),start=s.i.length-n;
  let mu=0;for(let k=0;k<n;k++)mu+=s.i[start+k]**2+s.q[start+k]**2;mu/=n;
  for(let k=0;k<n;k++){const p=s.i[start+k]**2+s.q[start+k]**2;re[k]=(p-mu)*(.5-.5*Math.cos(2*Math.PI*k/(n-1)));}
  const f=fft(re,im),bins=[];
  for(let k=1;k<n/2;k++){const hz=k*s.sampleRate/n;if(hz>=minRateHz&&hz<=maxRateHz)bins.push({hz,power:f.real[k]**2+f.imag[k]**2});}
  bins.sort((a,b)=>b.power-a.power);const best=bins[0];if(!best)return Object.freeze({symbolRateHz:null,confidence:0,reason:"No cyclic envelope peak in search range"});
  const floor=median(bins.map(x=>x.power)),ratio=best.power/Math.max(floor,1e-30),confidence=clamp((10*Math.log10(ratio)-3)/20,0,.95);
  return Object.freeze({symbolRateHz:confidence>=.15?best.hz:null,candidateHz:best.hz,confidence,peakToMedian:ratio,reason:"Envelope-cycle candidate only; constant-envelope modulation may not expose symbol timing"});
}

export function assessSynchronization(input,{symbolRate=null}={}){
  const s=input?.schema==="aurora.signal/1.0"?input:createSignal(input),carrier=estimateCarrier(s),timing=estimateSymbolRate(s);
  return Object.freeze({carrierOffsetHz:carrier.offsetHz,carrierCoherence:carrier.coherence,carrierLocked:carrier.coherence>.85,symbolRateHz:symbolRate??timing.symbolRateHz,timingConfidence:timing.confidence,timingLocked:Boolean(symbolRate)||timing.confidence>.65,notes:["Carrier offset is an estimate from mean complex phase increment.","Envelope-cycle timing is unavailable for many constant-envelope signals; no lock is asserted without evidence."]});
}

/** Full UASE analysis: detect first, characterize, classify conservatively, then suggest a decoder. */
export function analyzeSignal(input,{registry=null,fftSize=1024,hopSize=Math.floor(fftSize/2),thresholdDb=8,minSnrDb=6,classificationThreshold=.65,alphaHzCandidates=null}={}){
  const s=input?.schema==="aurora.signal/1.0"?input:createSignal(input);
  if(!powerOf2(fftSize)||fftSize<64)throw new RangeError("UASE fftSize must be a power of two of at least 64");
  if(s.i.length<fftSize)return signalResult("insufficient-data",{reason:`Need at least ${fftSize} samples for configured analysis`,sampleCount:s.i.length});
  const detection=detectSignals(s,{fftSize,hopSize,thresholdDb,minSnrDb});
  const carrier=estimateCarrier(s),timing=estimateSymbolRate(s);
  const cyclicAlphas=alphaHzCandidates??(timing.candidateHz?[timing.candidateHz]:[]);
  const cyclic=cyclicAlphas.map(alphaHz=>cyclicAutocorrelation(s,{alphaHz,lagSamples:1,component:"power"}));
  const rawModulation=recognizeModulation(s,{minimumConfidence:classificationThreshold});
  const modulation=detection.signals.length?rawModulation:{...rawModulation,modulation:"unknown",confidence:0,reason:"No emission passed signal-detection thresholds; modulation is not asserted"};
  const singleEmission=detection.signals.length===1;
  const selected=singleEmission&&modulation.modulation!=="unknown"&&modulation.confidence>=classificationThreshold?registry?.discover({modulation:modulation.modulation})??[]:[];
  const decoder=selected.length?{state:"candidate",id:selected[0].id,version:selected[0].version,modulation:modulation.modulation,confidence:modulation.confidence}: {state:"unsupported",reason:""};
  const reason=!detection.signals.length?"No emission met the detection threshold":detection.signals.length>1?"Multiple emissions overlap in the capture; isolate one channel before decoding":modulation.confidence<classificationThreshold?"Modulation confidence is below the decoder-selection threshold":`No installed decoder supports ${modulation.modulation}`;
  if(!selected.length)decoder.reason=reason;
  const sync=assessSynchronization(s);
  const synchronization=detection.signals.length===1?sync:{...sync,carrierLocked:false,timingLocked:false,notes:[...sync.notes,"Synchronization is not asserted for noise-only or multi-emission captures."]};
  return Object.freeze({state:"ready",sampleCount:s.i.length,detection:{noiseFloorDb:detection.noiseFloorDb,signalCount:detection.signals.length,signals:detection.signals},carrier,timing,cyclic,modulation,decoder,synchronization});
}
