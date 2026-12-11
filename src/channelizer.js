import { fft, isPowerOfTwo } from "./dsp.js";
import { createSignal } from "./signal-model.js";
import { analyzeSignal, detectSignals, estimateCarrier } from "./uase.js";

const TAU=2*Math.PI;
const clamp=(x,a,b)=>Math.max(a,Math.min(b,x));
function validateIq(i,q){
 if(!i||!q||!Number.isSafeInteger(i.length)||!Number.isSafeInteger(q.length)||i.length!==q.length)throw new RangeError("I/Q arrays must have matching lengths");
 for(let n=0;n<i.length;n++)if(!Number.isFinite(i[n])||!Number.isFinite(q[n]))throw new RangeError(`Non-finite IQ sample at ${n}`);
}
function sinc(x){return Math.abs(x)<1e-12?1:Math.sin(Math.PI*x)/(Math.PI*x);}
function besselI0(x){let sum=1,term=1,y=x*x/4;for(let k=1;k<40;k++){term*=y/(k*k);sum+=term;if(term<sum*1e-16)break;}return sum;}

/** Windowed-sinc low-pass prototype for an M-channel critically sampled PFB. */
export function designChannelizerPrototype(numChannels,{tapsPerPhase=16,cutoffFraction=.49,window="kaiser",kaiserBeta=8.6}={}){
 if(!isPowerOfTwo(numChannels)||numChannels<4)throw new RangeError("numChannels must be a power of two >= 4");
 if(!Number.isSafeInteger(tapsPerPhase)||tapsPerPhase<4||tapsPerPhase>64)throw new RangeError("tapsPerPhase must be 4..64");
 if(!Number.isFinite(cutoffFraction)||cutoffFraction<=0||cutoffFraction>=.5)throw new RangeError("cutoffFraction must be between 0 and 0.5");
 if(!["hann","blackman","kaiser"].includes(window))throw new RangeError("Unsupported prototype window");
 if(!Number.isFinite(kaiserBeta)||kaiserBeta<0||kaiserBeta>16)throw new RangeError("kaiserBeta must be between 0 and 16");
 const length=numChannels*tapsPerPhase,mid=(length-1)/2,fc=cutoffFraction/numChannels,taps=new Float64Array(length);
 let sum=0;
 for(let n=0;n<length;n++){
  const x=n-mid,r=2*fc*sinc(2*fc*x);
  const z=2*n/(length-1)-1,w=window==="hann"?.5-.5*Math.cos(TAU*n/(length-1)):window==="blackman"?.42-.5*Math.cos(TAU*n/(length-1))+.08*Math.cos(2*TAU*n/(length-1)):besselI0(kaiserBeta*Math.sqrt(Math.max(0,1-z*z)))/besselI0(kaiserBeta);
  taps[n]=r*w;sum+=taps[n];
 }
 for(let n=0;n<length;n++)taps[n]/=sum;
 return taps;
}
function signedChannelOffset(index,numChannels,sampleRate){
 const k=index<=numChannels/2?index:index-numChannels;
 return k*sampleRate/numChannels;
}

/**
 * Stateful critically-sampled polyphase FFT analysis filter bank.
 * Every M accepted input samples produce one complex sample per selected channel.
 * Input history, partial decimation phase and output work are fixed/bounded.
 */
export class PolyphaseChannelizer{
 constructor(sampleRate,{numChannels=8,tapsPerPhase=12,prototypeTaps=null,channels=null,maxFramesPerPush=64}={}){
  if(!Number.isFinite(sampleRate)||sampleRate<=0)throw new RangeError("sampleRate must be positive");
  if(!isPowerOfTwo(numChannels)||numChannels<4)throw new RangeError("numChannels must be a power of two >= 4");
  if(!Number.isSafeInteger(maxFramesPerPush)||maxFramesPerPush<1)throw new RangeError("maxFramesPerPush must be positive");
  this.sampleRate=sampleRate;this.numChannels=numChannels;this.channelSampleRate=sampleRate/numChannels;
  this.taps=prototypeTaps?Float64Array.from(prototypeTaps):designChannelizerPrototype(numChannels,{tapsPerPhase});
  if(!this.taps.length||this.taps.length%numChannels!==0||this.taps.some(x=>!Number.isFinite(x)))throw new RangeError("Prototype taps must be finite and a multiple of channel count");
  this.tapsPerPhase=this.taps.length/numChannels;this.maxFramesPerPush=maxFramesPerPush;
  this.historyI=new Float64Array(this.taps.length);this.historyQ=new Float64Array(this.taps.length);
  this.writeIndex=0;this.historyCount=0;this.phaseCount=0;this.totalAcceptedSamples=0;this.framesEmitted=0;this.backpressureEvents=0;
  this.channelIndices=[];this.selectChannels(channels??Array.from({length:numChannels},(_,k)=>k));
 }
 get bufferedSamples(){return this.phaseCount;}
 get bufferCapacity(){return this.taps.length+this.numChannels-1;}
 selectChannels(indices){
  if(!Array.isArray(indices)||!indices.length)throw new RangeError("Select at least one channel");
  const unique=[...new Set(indices)];
  if(unique.some(k=>!Number.isSafeInteger(k)||k<0||k>=this.numChannels))throw new RangeError("Channel index outside channelizer");
  this.channelIndices=unique.sort((a,b)=>a-b);return this.channelIndices.slice();
 }
 _write(i,q){
  this.historyI[this.writeIndex]=i;this.historyQ[this.writeIndex]=q;
  this.writeIndex=(this.writeIndex+1)%this.taps.length;this.historyCount=Math.min(this.historyCount+1,this.taps.length);
 }
 _frame(){
  const m=this.numChannels,pr=new Float64Array(m),pi=new Float64Array(m);
  for(let phase=0;phase<m;phase++){
   let rr=0,ii=0;
   for(let tap=0;tap<this.tapsPerPhase;tap++){
    const age=phase+tap*m;
    if(age>=this.historyCount)continue;
    let at=this.writeIndex-1-age;if(at<0)at+=this.taps.length;
    const h=this.taps[age];rr+=this.historyI[at]*h;ii+=this.historyQ[at]*h;
   }
   pr[phase]=rr;pi[phase]=ii;
  }
  const transformed=fft(pr,pi),channels=[];
  for(const k of this.channelIndices){
   const bin=(m-k)%m;
   channels.push({channelIndex:k,centerOffsetHz:signedChannelOffset(k,m,this.sampleRate),
    i:transformed.real[bin],q:transformed.imag[bin]});
  }
  this.framesEmitted++;
  return channels;
 }
 push(i,q){
  validateIq(i,q);const out=new Map(this.channelIndices.map(k=>[k,{i:[],q:[]} ]));
  let acceptedSamples=0,frames=0;
  while(acceptedSamples<i.length){
   if(this.phaseCount===0&&frames>=this.maxFramesPerPush)break;
   this._write(i[acceptedSamples],q[acceptedSamples]);acceptedSamples++;this.totalAcceptedSamples++;this.phaseCount++;
   if(this.phaseCount===this.numChannels){
    const values=this._frame();
    for(const v of values){const target=out.get(v.channelIndex);target.i.push(v.i);target.q.push(v.q);}
    this.phaseCount=0;frames++;
   }
  }
  if(acceptedSamples<i.length)this.backpressureEvents++;
  const channels=this.channelIndices.map(k=>({channelIndex:k,centerOffsetHz:signedChannelOffset(k,this.numChannels,this.sampleRate),
   sampleRate:this.channelSampleRate,i:Float64Array.from(out.get(k).i),q:Float64Array.from(out.get(k).q)}));
  return {acceptedSamples,backpressure:acceptedSamples<i.length,framesEmitted:frames,channels,bufferedSamples:this.phaseCount,
   bufferCapacity:this.bufferCapacity,totalAcceptedSamples:this.totalAcceptedSamples,backpressureEvents:this.backpressureEvents};
 }
 reset(){
  this.historyI.fill(0);this.historyQ.fill(0);this.writeIndex=0;this.historyCount=0;this.phaseCount=0;
  this.totalAcceptedSamples=0;this.framesEmitted=0;this.backpressureEvents=0;
 }
}

/** Map detected RF emissions to their nearest PFB channel and residual baseband offset. */
export function selectChannelCandidates(detection,{sampleRate,numChannels,maxChannels=numChannels}={}){
 if(!Number.isFinite(sampleRate)||sampleRate<=0||!isPowerOfTwo(numChannels)||numChannels<4)throw new RangeError("Valid sampleRate and power-of-two numChannels are required");
 if(!Number.isSafeInteger(maxChannels)||maxChannels<1)throw new RangeError("maxChannels must be positive");
 const spacing=sampleRate/numChannels,byChannel=new Map();
 for(const emission of detection?.signals??[]){
  if(!Number.isFinite(emission.centerOffsetHz))continue;
  const raw=Math.round(emission.centerOffsetHz/spacing),index=((raw%numChannels)+numChannels)%numChannels;
  const center=signedChannelOffset(index,numChannels,sampleRate),residual=emission.centerOffsetHz-center;
  const candidate={channelIndex:index,centerOffsetHz:center,residualFrequencyHz:residual,emissionCenterOffsetHz:emission.centerOffsetHz,
   bandwidthHz:emission.bandwidthHz??spacing,snrDb:emission.snrDb??0,confidence:emission.confidence??0,
   centerFrequencyHz:emission.centerFrequencyHz==null?null:emission.centerFrequencyHz};
  const previous=byChannel.get(index);if(!previous||candidate.snrDb>previous.snrDb)byChannel.set(index,candidate);
 }
 return [...byChannel.values()].sort((a,b)=>b.snrDb-a.snrDb).slice(0,maxChannels);
}

/** Stateful complex NCO. Positive offset estimates are mixed down with a negative phase rotation. */
export class FrequencyCorrector{
 constructor(sampleRate,offsetHz,{phase=0}={}){
  if(!Number.isFinite(sampleRate)||sampleRate<=0||!Number.isFinite(offsetHz)||Math.abs(offsetHz)>=sampleRate/2)throw new RangeError("Invalid frequency-corrector rate or offset");
  if(!Number.isFinite(phase))throw new RangeError("phase must be finite");
  this.sampleRate=sampleRate;this.offsetHz=offsetHz;this.phase=phase;this.step=-TAU*offsetHz/sampleRate;
 }
 process(i,q){
  validateIq(i,q);const re=new Float64Array(i.length),im=new Float64Array(i.length);
  for(let n=0;n<i.length;n++){const c=Math.cos(this.phase),s=Math.sin(this.phase);re[n]=i[n]*c-q[n]*s;im[n]=i[n]*s+q[n]*c;this.phase+=this.step;if(this.phase>Math.PI||this.phase< -Math.PI)this.phase=((this.phase+Math.PI)%(TAU)+TAU)%TAU-Math.PI;}
  return {i:re,q:im};
 }
 setOffset(offsetHz){if(!Number.isFinite(offsetHz)||Math.abs(offsetHz)>=this.sampleRate/2)throw new RangeError("offsetHz must be inside Nyquist");this.offsetHz=offsetHz;this.step=-TAU*offsetHz/this.sampleRate;return this.phase;}
 reset(phase=0){if(!Number.isFinite(phase))throw new RangeError("phase must be finite");this.phase=phase;}
}

/** Root-raised-cosine pulse-shaping / matched-filter prototype. */
export function designRootRaisedCosine(samplesPerSymbol,{spanSymbols=8,rolloff=.35}={}){
 if(!Number.isFinite(samplesPerSymbol)||samplesPerSymbol<=1)throw new RangeError("samplesPerSymbol must exceed one");
 if(!Number.isSafeInteger(spanSymbols)||spanSymbols<2||spanSymbols>32)throw new RangeError("spanSymbols must be 2..32");
 if(!Number.isFinite(rolloff)||rolloff<0||rolloff>1)throw new RangeError("rolloff must be 0..1");
 const length=Math.ceil(samplesPerSymbol*spanSymbols)+1,taps=new Float64Array(length),mid=(length-1)/2;
 for(let n=0;n<length;n++){
  const t=(n-mid)/samplesPerSymbol,at=4*rolloff*t;
  if(Math.abs(t)<1e-10)taps[n]=1+rolloff*(4/Math.PI-1);
  else if(rolloff>0&&Math.abs(Math.abs(at)-1)<1e-8)taps[n]=rolloff/Math.sqrt(2)*((1+2/Math.PI)*Math.sin(Math.PI/(4*rolloff))+(1-2/Math.PI)*Math.cos(Math.PI/(4*rolloff)));
  else if(rolloff===0)taps[n]=Math.sin(Math.PI*t)/(Math.PI*t);
  else taps[n]=(Math.sin(Math.PI*t*(1-rolloff))+4*rolloff*t*Math.cos(Math.PI*t*(1+rolloff)))/(Math.PI*t*(1-at*at));
 }
 const energy=Math.sqrt(taps.reduce((sum,x)=>sum+x*x,0));for(let n=0;n<length;n++)taps[n]/=energy;
 return taps;
}

/** Stateful complex FIR matched filter with finite history and arbitrary block boundaries. */
export class ComplexMatchedFilter{
 constructor(taps){
  if(!taps||!taps.length||Array.from(taps).some(x=>!Number.isFinite(x)))throw new TypeError("Finite FIR taps are required");
  this.taps=Float64Array.from(taps);this.historyI=new Float64Array(this.taps.length);this.historyQ=new Float64Array(this.taps.length);this.writeIndex=0;
 }
 process(i,q){
  validateIq(i,q);const re=new Float64Array(i.length),im=new Float64Array(i.length);
  for(let n=0;n<i.length;n++){
   this.historyI[this.writeIndex]=i[n];this.historyQ[this.writeIndex]=q[n];let rr=0,ii=0,at=this.writeIndex;
   for(let k=0;k<this.taps.length;k++){const h=this.taps[k];rr+=this.historyI[at]*h;ii+=this.historyQ[at]*h;if(--at<0)at=this.taps.length-1;}
   re[n]=rr;im[n]=ii;this.writeIndex=(this.writeIndex+1)%this.taps.length;
  }
  return {i:re,q:im};
 }
 reset(){this.historyI.fill(0);this.historyQ.fill(0);this.writeIndex=0;}
}

/** Bounded Gardner timing loop with linear fractional-delay interpolation and explicit backpressure. */
export class GardnerTimingRecovery{
 constructor(samplesPerSymbol,{maxBufferedSamples=8192,proportionalGain=.01,integralGain=.0001,initialPhase=0,maxClockDeviation=.1,errorSmoothing=.2}={}){
  if(!Number.isFinite(samplesPerSymbol)||samplesPerSymbol<=2)throw new RangeError("Gardner recovery requires >2 input samples per symbol");
  if(!Number.isSafeInteger(maxBufferedSamples)||maxBufferedSamples<Math.ceil(samplesPerSymbol*2)+4)throw new RangeError("Timing buffer is too small");
  for(const [v,n] of [[proportionalGain,"proportionalGain"],[integralGain,"integralGain"],[initialPhase,"initialPhase"],[maxClockDeviation,"maxClockDeviation"],[errorSmoothing,"errorSmoothing"]])if(!Number.isFinite(v))throw new RangeError(`${n} must be finite`);
  if(proportionalGain<0||integralGain<0||initialPhase<0||maxClockDeviation<=0||maxClockDeviation>.25||errorSmoothing<0||errorSmoothing>1)throw new RangeError("Invalid Gardner loop configuration");
  this.nominal=samplesPerSymbol;this.omega=samplesPerSymbol;this.maxBufferedSamples=maxBufferedSamples;
  this.kp=proportionalGain;this.ki=integralGain;this.maxClockDeviation=maxClockDeviation;this.errorSmoothing=errorSmoothing;
  this.nextTime=initialPhase;this.filteredError=0;this.lastError=0;this.errorPower=0;this.updateCount=0;this.head=0;this.count=0;
  this.bufferI=new Float64Array(maxBufferedSamples);this.bufferQ=new Float64Array(maxBufferedSamples);this.totalAcceptedSamples=0;
 }
 get clockOffsetPpm(){return (this.omega/this.nominal-1)*1e6;}
 _sample(time){
  const n=Math.floor(time),fraction=time-n,a=(this.head+n)%this.maxBufferedSamples,b=(a+1)%this.maxBufferedSamples;
  return [this.bufferI[a]*(1-fraction)+this.bufferI[b]*fraction,this.bufferQ[a]*(1-fraction)+this.bufferQ[b]*fraction];
 }
 push(i,q){
  validateIq(i,q);const free=this.maxBufferedSamples-this.count,accepted=Math.min(free,i.length);
  for(let n=0;n<accepted;n++){const at=(this.head+this.count+n)%this.maxBufferedSamples;this.bufferI[at]=i[n];this.bufferQ[at]=q[n];}
  this.count+=accepted;this.totalAcceptedSamples+=accepted;
  const oi=[],oq=[],errors=[];
  while(this.nextTime+this.omega+1<this.count){
   const early=this._sample(this.nextTime),middle=this._sample(this.nextTime+this.omega/2),late=this._sample(this.nextTime+this.omega);
   const rawError=(early[0]-late[0])*middle[0]+(early[1]-late[1])*middle[1];
   const energy=middle[0]*middle[0]+middle[1]*middle[1]+1e-12;
   const error=clamp(rawError/energy,-1,1);
   this.filteredError+=(error-this.filteredError)*this.errorSmoothing;
   this.lastError=this.filteredError;this.errorPower+=(this.filteredError*this.filteredError-this.errorPower)*.02;this.updateCount++;
   oi.push(middle[0]);oq.push(middle[1]);errors.push(this.filteredError);
   const low=this.nominal*(1-this.maxClockDeviation),high=this.nominal*(1+this.maxClockDeviation);
   this.omega=clamp(this.omega+this.ki*this.filteredError,low,high);
   this.nextTime+=this.omega+this.kp*this.filteredError;
  }
  const discard=Math.max(0,Math.min(this.count-2,Math.floor(this.nextTime)-1));
  if(discard){this.head=(this.head+discard)%this.maxBufferedSamples;this.count-=discard;this.nextTime-=discard;}
  return {acceptedSamples:accepted,backpressure:accepted<i.length,i:Float64Array.from(oi),q:Float64Array.from(oq),timingErrors:Float64Array.from(errors),
   meanAbsoluteTimingError:errors.length?errors.reduce((s,x)=>s+Math.abs(x),0)/errors.length:Math.abs(this.lastError),
   timingErrorRms:Math.sqrt(this.errorPower),clockOffsetPpm:this.clockOffsetPpm,updates:this.updateCount,
   bufferedSamples:this.count,bufferCapacity:this.maxBufferedSamples,estimatedSamplesPerSymbol:this.omega,totalAcceptedSamples:this.totalAcceptedSamples};
 }
 reset(){this.bufferI.fill(0);this.bufferQ.fill(0);this.head=this.count=this.totalAcceptedSamples=0;this.nextTime=0;this.omega=this.nominal;this.filteredError=this.lastError=this.errorPower=0;this.updateCount=0;}
}

/**
 * Batch reference workflow: detect emissions, map them to PFB bins, channelize,
 * correct each channel, optionally matched-filter/time-recover, then run UASE independently.
 */
export function analyzeChannelizedCapture(input,{numChannels=8,tapsPerPhase=12,channels=null,registry=null,fftSize=512,
 thresholdDb=8,minSnrDb=6,classificationThreshold=.65,symbolRateHz=null,rolloff=.35,matchedFilter=true}={}){
 const signal=input?.schema==="aurora.signal/1.0"?input:createSignal(input);
 if(signal.i.length<numChannels*64)throw new RangeError("Capture must contain at least 64 output samples per channel");
 const safeFft=Math.min(fftSize,2**Math.floor(Math.log2(signal.i.length)));
 if(!isPowerOfTwo(safeFft)||safeFft<64)throw new RangeError("fftSize must be a power of two >= 64");
 const detection=detectSignals(signal,{fftSize:safeFft,thresholdDb,minSnrDb});
 const automatic=selectChannelCandidates(detection,{sampleRate:signal.sampleRate,numChannels});
 const chosen=channels?channels.map(k=>typeof k==="number"?{channelIndex:k,centerOffsetHz:signedChannelOffset(k,numChannels,signal.sampleRate),residualFrequencyHz:0}:k):automatic;
 const unique=[...new Map(chosen.map(x=>[x.channelIndex,x])).values()];
 if(!unique.length)return {state:"no-emissions",detection,channels:[]};
 const bank=new PolyphaseChannelizer(signal.sampleRate,{numChannels,tapsPerPhase,channels:unique.map(x=>x.channelIndex),maxFramesPerPush:128});
 const collected=new Map(unique.map(x=>[x.channelIndex,{i:[],q:[]} ]));
 let offset=0;
 while(offset<signal.i.length){
  const result=bank.push(signal.i.subarray(offset),signal.q.subarray(offset));offset+=result.acceptedSamples;
  for(const channel of result.channels){const target=collected.get(channel.channelIndex);for(const v of channel.i)target.i.push(v);for(const v of channel.q)target.q.push(v);}
  if(result.acceptedSamples===0)throw new Error("Channelizer made no progress under backpressure");
 }
 const results=[];
 for(const selection of unique){
  const raw=collected.get(selection.channelIndex),ci=Float64Array.from(raw.i),cq=Float64Array.from(raw.q);
  const rawSignal=createSignal({i:ci,q:cq,sampleRate:bank.channelSampleRate,centerFrequencyHz:signal.centerFrequencyHz==null?null:signal.centerFrequencyHz+selection.centerOffsetHz,
   source:signal.source,metadata:{...signal.metadata,channelIndex:selection.channelIndex,channelizer:"polyphase-fft"}});
  const carrier=estimateCarrier(rawSignal),offsetHz=carrier.coherence>=.55?carrier.offsetHz:0;
  const corrector=new FrequencyCorrector(bank.channelSampleRate,clamp(offsetHz,-bank.channelSampleRate*.499,bank.channelSampleRate*.499));
  const corrected=corrector.process(ci,cq);
  const correctedSignal=createSignal({i:corrected.i,q:corrected.q,sampleRate:bank.channelSampleRate,centerFrequencyHz:rawSignal.centerFrequencyHz,
   source:signal.source,metadata:{...rawSignal.metadata,estimatedOffsetHz:offsetHz,correctionApplied:offsetHz!==0}});
  const preSize=Math.min(fftSize,2**Math.floor(Math.log2(corrected.i.length)));
  const preAnalysis=preSize>=64?analyzeSignal(correctedSignal,{registry:null,fftSize:preSize,classificationThreshold}):
   {state:"insufficient-data",timing:{symbolRateHz:null,confidence:0},modulation:{modulation:"unknown",confidence:0}};
  const inferredRate=preAnalysis.timing?.confidence>=.65?preAnalysis.timing.symbolRateHz:null;
  const activeSymbolRate=symbolRateHz??inferredRate;
  const samplesPerSymbol=activeSymbolRate?bank.channelSampleRate/activeSymbolRate:null;
  const timingEligible=symbolRateHz!==null||["BPSK","QPSK","8PSK"].includes(preAnalysis.modulation?.modulation);
  let filtered=corrected,timing=null,matched=false;
  if(matchedFilter&&timingEligible&&samplesPerSymbol>2){
   const fir=new ComplexMatchedFilter(designRootRaisedCosine(samplesPerSymbol,{rolloff}));
   filtered=fir.process(corrected.i,corrected.q);matched=true;
  }
  if(timingEligible&&samplesPerSymbol>2){
   const loop=new GardnerTimingRecovery(samplesPerSymbol),out=loop.push(filtered.i,filtered.q);
   timing={symbolRateHz:activeSymbolRate,recoveredSymbols:out.i.length,estimatedSamplesPerSymbol:out.estimatedSamplesPerSymbol,meanAbsoluteTimingError:out.timingErrors.length?meanAbs(out.timingErrors):0};
  }
  const usable=matched?filtered:corrected;
  const n=Math.min(fftSize,2**Math.floor(Math.log2(usable.i.length)));
  const analysis=n>=64?analyzeSignal(createSignal({i:usable.i,q:usable.q,sampleRate:bank.channelSampleRate,
   centerFrequencyHz:rawSignal.centerFrequencyHz,source:signal.source,metadata:correctedSignal.metadata}),{registry,fftSize:n,classificationThreshold}):
   {state:"insufficient-data",decoder:{state:"unsupported",reason:"Not enough channel samples for UASE"},modulation:{modulation:"unknown",confidence:0}};
  results.push({channelIndex:selection.channelIndex,centerOffsetHz:selection.centerOffsetHz,residualFrequencyHz:selection.residualFrequencyHz??offsetHz,
   centerFrequencyHz:rawSignal.centerFrequencyHz,outputSampleRate:bank.channelSampleRate,sampleCount:ci.length,carrierEstimateHz:carrier.offsetHz,
   carrierCoherence:carrier.coherence,frequencyCorrectionHz:offsetHz,matchedFilterApplied:matched,timing,modulation:analysis.modulation,
   decoder:analysis.decoder,analysis,samples:corrected});
 }
 return {state:"analyzed",inputSampleRate:signal.sampleRate,channelSampleRate:bank.channelSampleRate,numChannels,detection,selectedChannels:unique.map(x=>x.channelIndex),channels:results};
}
function meanAbs(values){let sum=0;for(const x of values)sum+=Math.abs(x);return sum/values.length;}
