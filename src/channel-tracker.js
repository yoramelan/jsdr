import { createSignal } from "./signal-model.js";
import { fft } from "./dsp.js";
import { analyzeSignal } from "./uase.js";
import { FrequencyCorrector, ComplexMatchedFilter, GardnerTimingRecovery, designRootRaisedCosine } from "./channelizer.js";
import { ComplexEmissionSeparator } from "./channel-separator.js";

const clamp=(x,a,b)=>Math.max(a,Math.min(b,x));
const binCenter=(k,m,fs)=>(k<=m/2?k:k-m)*fs/m;
const wrapFrequency=(hz,fs)=>((hz+fs/2)%fs+fs)%fs-fs/2;
function checkIq(i,q){if(!i||!q||i.length!==q.length)throw new RangeError("Channel I/Q lengths must match");for(let n=0;n<i.length;n++)if(!Number.isFinite(i[n])||!Number.isFinite(q[n]))throw new RangeError("Channel samples must be finite");}

function median(values){if(!values.length)return 0;const a=values.slice().sort((x,y)=>x-y);return a[a.length>>1];}
function cloneTimingLoop(loop){
 if(!loop)return null;const copy=new GardnerTimingRecovery(loop.nominal,{maxBufferedSamples:loop.maxBufferedSamples,proportionalGain:loop.kp,integralGain:loop.ki,
  initialPhase:loop.nextTime,maxClockDeviation:loop.maxClockDeviation,errorSmoothing:loop.errorSmoothing});
 copy.omega=loop.omega;copy.filteredError=loop.filteredError;copy.lastError=loop.lastError;copy.errorPower=loop.errorPower;copy.updateCount=loop.updateCount;
 copy.head=loop.head;copy.count=loop.count;copy.totalAcceptedSamples=loop.totalAcceptedSamples;copy.bufferI.set(loop.bufferI);copy.bufferQ.set(loop.bufferQ);return copy;
}
function cloneMatchedFilter(filter){
 if(!filter)return null;const copy=new ComplexMatchedFilter(filter.taps);copy.writeIndex=filter.writeIndex;copy.historyI.set(filter.historyI);copy.historyQ.set(filter.historyQ);return copy;
}
/** Multi-peak detector for narrow emissions that a thresholded spectrum grouping can merge. */
export function detectIndependentEmissionPeaks(i,q,sampleRate,{fftSize=512,minPeakSnrDb=12,maxEmissions=8,minSeparationBins=6}={}){
 checkIq(i,q);if(!Number.isFinite(sampleRate)||sampleRate<=0)throw new RangeError("sampleRate must be positive");
 let n=1;while(n*2<=Math.min(i.length,fftSize))n*=2;if(n<64)return [];
 const re=new Float64Array(n),im=new Float64Array(n);
 for(let k=0;k<n;k++){const w=.5-.5*Math.cos(2*Math.PI*k/(n-1));re[k]=i[k]*w;im[k]=q[k]*w;}
 const transformed=fft(re,im),power=Array.from({length:n},(_,k)=>transformed.real[k]**2+transformed.imag[k]**2);
 const candidates=[];
 for(let k=3;k<n-3;k++){
  if(power[k]<power[k-1]||power[k]<=power[k+1])continue;
  const local=[];for(let d=4;d<=14;d++){local.push(power[(k-d+n)%n],power[(k+d)%n]);}
  const floor=Math.max(median(local),1e-24),snrDb=10*Math.log10(Math.max(power[k],1e-24)/floor);
  if(snrDb<minPeakSnrDb)continue;
  const a=Math.log(Math.max(power[k-1],1e-24)),b=Math.log(Math.max(power[k],1e-24)),c=Math.log(Math.max(power[k+1],1e-24));
  const delta=clamp(.5*(a-c)/(a-2*b+c||1),-.5,.5),signed=k<=n/2?k:k-n;
  let left=k,right=k;while(left>1&&power[left-1]>=power[k]*.25&&k-left<24)left--;while(right<n-2&&power[right+1]>=power[k]*.25&&right-k<24)right++;
  candidates.push({centerOffsetHz:(signed+delta)*sampleRate/n,bandwidthHz:Math.max(2,signed===k?right-left+1:right-left+1)*sampleRate/n,
   snrDb,confidence:clamp(1-Math.exp(-snrDb/20),0,.999),peakPower:power[k],bin:k});
 }
 candidates.sort((a,b)=>b.peakPower-a.peakPower);const selected=[];
 for(const item of candidates){if(selected.every(x=>Math.min(Math.abs(x.bin-item.bin),n-Math.abs(x.bin-item.bin))>=minSeparationBins))selected.push(item);if(selected.length>=maxEmissions)break;}
 return selected.sort((a,b)=>a.centerOffsetHz-b.centerOffsetHz).map((x,index)=>({...x,id:"spectral-peak-"+(index+1),kind:"narrowband-peak"}));
}

/** Fixed-capacity complex IQ history; snapshots are chronological copies. */
export class BoundedIqWindow{
 constructor(capacity){if(!Number.isSafeInteger(capacity)||capacity<64)throw new RangeError("Window capacity must be >= 64");this.capacity=capacity;this.i=new Float64Array(capacity);this.q=new Float64Array(capacity);this.head=0;this.count=0;this.totalWritten=0;}
 push(i,q){checkIq(i,q);for(let n=0;n<i.length;n++){const at=(this.head+this.count)%this.capacity;this.i[at]=i[n];this.q[at]=q[n];if(this.count<this.capacity)this.count++;else this.head=(this.head+1)%this.capacity;this.totalWritten++;}return {acceptedSamples:i.length,bufferedSamples:this.count,capacity:this.capacity};}
 snapshot(){const i=new Float64Array(this.count),q=new Float64Array(this.count);for(let n=0;n<this.count;n++){const at=(this.head+n)%this.capacity;i[n]=this.i[at];q[n]=this.q[at];}return {i,q};}
 reset(){this.i.fill(0);this.q.fill(0);this.head=0;this.count=0;this.totalWritten=0;}
}

/**
 * Persistent rolling UASE for PFB outputs. Each channel owns a bounded ring,
 * phase-continuous NCO, confidence history and synchronization holdover state.
 * Adjacent-bin handoff retains track identity and NCO phase when RF centers agree.
 */
export class PersistentChannelAnalyzer{
 constructor(sampleRate,{numChannels=8,windowSize=4096,analysisHop=1024,fftSize=512,historyLength=32,lossAfter=3,reacquireAfter=2,
  registry=null,classificationThreshold=.65,frequencyUpdate=.2,timingRecovery=true,rolloff=.35,maxTracks=64,
  handoffAfter=2,handoffMarginDb=1.5,maxHandoffEvents=128,maxEmissionsPerChannel=8,frameCollector=null}={}){
  if(!Number.isFinite(sampleRate)||sampleRate<=0||!Number.isSafeInteger(numChannels)||numChannels<4||(numChannels&(numChannels-1))!==0)throw new RangeError("Invalid sample rate or channel count");
  if(!Number.isSafeInteger(windowSize)||windowSize<fftSize||!Number.isSafeInteger(fftSize)||fftSize<64||(fftSize&(fftSize-1))!==0||!Number.isSafeInteger(analysisHop)||analysisHop<1)throw new RangeError("Invalid rolling analysis dimensions");
  if(!Number.isSafeInteger(historyLength)||historyLength<1||!Number.isSafeInteger(lossAfter)||lossAfter<1||!Number.isSafeInteger(reacquireAfter)||reacquireAfter<1||!Number.isSafeInteger(maxTracks)||maxTracks<1||!Number.isSafeInteger(handoffAfter)||handoffAfter<1||!Number.isSafeInteger(maxHandoffEvents)||maxHandoffEvents<1||!Number.isSafeInteger(maxEmissionsPerChannel)||maxEmissionsPerChannel<1||maxEmissionsPerChannel>32||!Number.isFinite(handoffMarginDb)||handoffMarginDb<0)throw new RangeError("Invalid tracking limits");
  this.sampleRate=sampleRate;this.numChannels=numChannels;this.channelSampleRate=sampleRate/numChannels;this.windowSize=windowSize;this.analysisHop=analysisHop;this.fftSize=fftSize;
  this.historyLength=historyLength;this.lossAfter=lossAfter;this.reacquireAfter=reacquireAfter;this.registry=registry;this.classificationThreshold=classificationThreshold;
  this.frequencyUpdate=clamp(frequencyUpdate,0,1);this.timingRecoveryEnabled=timingRecovery;this.rolloff=rolloff;this.maxTracks=maxTracks;
  this.handoffAfter=handoffAfter;this.handoffMarginDb=handoffMarginDb;this.maxHandoffEvents=maxHandoffEvents;this.maxEmissionsPerChannel=maxEmissionsPerChannel;this.handoffEvents=[];this.frameCollector=frameCollector;
  this.channels=new Map();this.tracks=new Map();this.nextTrack=1;this.analysisCount=0;this.totalInputSamples=0;this.totalChannelSamples=0;
  for(let k=0;k<numChannels;k++)this.channels.set(k,this._newChannel(k));
 }
 _newChannel(k){return {channelIndex:k,window:new BoundedIqWindow(this.windowSize),corrector:new FrequencyCorrector(this.channelSampleRate,0),samplesSinceAnalysis:0,
  trackId:null,lastTrackId:null,trackIds:new Set(),segmentI:new Float64Array(this.analysisHop),segmentQ:new Float64Array(this.analysisHop),segmentCount:0,hitCount:0,missCount:0,pendingHandoffTrackId:null,pendingHandoffHits:0,state:"searching",lastAnalysis:null,confidenceHistory:new Float64Array(this.historyLength),historyHead:0,historyCount:0,
  synchronization:{carrierLocked:false,timingLocked:false,state:"unlocked",holdover:0},matchedFilter:null,timingLoop:null,timingSymbols:0,frequencyEstimateHz:0};}
 _pushHistory(ch,v){ch.confidenceHistory[ch.historyHead]=v;ch.historyHead=(ch.historyHead+1)%this.historyLength;ch.historyCount=Math.min(this.historyLength,ch.historyCount+1);}
 _history(values,head,count){const out=[];for(let n=0;n<count;n++)out.push(values[(head-count+n+this.historyLength)%this.historyLength]);return out;}
 _newTrack(ch,center,confidence,snrDb){const track={id:`aurora-track-${this.nextTrack++}`,channelIndex:ch.channelIndex,absoluteCenterOffsetHz:center,confidence,snrDb,state:"acquiring",
  missCount:0,reacquireHits:1,lastSeenSample:this.totalInputSamples,lastCenterSample:this.totalInputSamples,frequencyRateHzPerSample:0,frequencyCorrectionHz:ch.corrector.offsetHz,carrierPhase:ch.corrector.phase,
  confidenceHistory:new Float64Array(this.historyLength),historyHead:0,historyCount:0,synchronization:{carrierLocked:false,timingLocked:false,state:"unlocked"},matchedFilter:cloneMatchedFilter(ch.matchedFilter),timingLoop:cloneTimingLoop(ch.timingLoop),timingSymbols:ch.timingSymbols,
  separatedWindow:new BoundedIqWindow(this.windowSize),separator:null,lastEmissionAnalysis:null,separation:{state:"pending",samples:0,delaySamples:0}};
  this.tracks.set(track.id,track);ch.trackIds.add(track.id);ch.trackId=track.id;ch.lastTrackId=track.id;return track;}
 _absoluteCenter(ch,emission){
  const local=wrapFrequency((emission.centerOffsetHz??0)+ch.corrector.offsetHz,this.channelSampleRate);
  const base=binCenter(ch.channelIndex,this.numChannels,this.sampleRate)+local;
  if(Math.abs(local)<this.channelSampleRate*.35)return base;
  let best=base,bestDistance=Infinity;
  for(const candidate of this.tracks.values()){
   const bins=Math.min((candidate.channelIndex-ch.channelIndex+this.numChannels)%this.numChannels,(ch.channelIndex-candidate.channelIndex+this.numChannels)%this.numChannels);
   if(bins>1||candidate.state==="merged")continue;
   const unwrapped=base+Math.round((candidate.absoluteCenterOffsetHz-base)/this.channelSampleRate)*this.channelSampleRate;
   const distance=Math.abs(candidate.absoluteCenterOffsetHz-unwrapped);
   if(distance<bestDistance){bestDistance=distance;best=unwrapped;}
  }
  return best;
 }
 _findTrack(ch,center,snrDb,used=new Set()){
  const tolerance=Math.max(8,this.channelSampleRate*.08);
  let candidate=null,best=Infinity;
  for(const item of this.tracks.values()){
   if(used.has(item.id)||item.state==="merged"||item.missCount>this.lossAfter+2)continue;
   const distanceSamples=Math.max(0,this.totalInputSamples-item.lastCenterSample);
   const predicted=item.absoluteCenterOffsetHz+(item.frequencyRateHzPerSample??0)*distanceSamples;
   const bins=Math.min((item.channelIndex-ch.channelIndex+this.numChannels)%this.numChannels,(ch.channelIndex-item.channelIndex+this.numChannels)%this.numChannels);
   if(bins>1)continue;
   const distance=Math.abs(predicted-center);
   const gate=item.channelIndex===ch.channelIndex?tolerance:tolerance*.75;
   if(distance<=gate&&distance<best){best=distance;candidate=item;}
  }
  if(candidate&&candidate.channelIndex!==ch.channelIndex){
   const source=this.channels.get(candidate.channelIndex);
   const target=this.channels.get(ch.channelIndex);
   if(source&&target){
    const sourceLost=candidate.missCount>=this.lossAfter||candidate.state==="lost";
    const targetClearlyStronger=snrDb>=(candidate.snrDb??-Infinity)+this.handoffMarginDb;
    if(!sourceLost&&!targetClearlyStronger){ch.pendingHandoffTrackId=candidate.id;ch.pendingHandoffHits=0;return null;}
    if(ch.pendingHandoffTrackId===candidate.id)ch.pendingHandoffHits++;else{ch.pendingHandoffTrackId=candidate.id;ch.pendingHandoffHits=1;}
    if(ch.pendingHandoffHits<this.handoffAfter)return null;
    this.handoffTrack(candidate.id,ch.channelIndex,{absoluteCenterOffsetHz:center,reason:"automatic"});
    ch.pendingHandoffTrackId=null;ch.pendingHandoffHits=0;
   }
  }
  if(candidate){ch.trackId=candidate.id;ch.lastTrackId=candidate.id;ch.trackIds.add(candidate.id);return candidate;}
  if(this.tracks.size>=this.maxTracks){const expired=[...this.tracks.values()].filter(x=>x.state==="lost"||x.state==="merged").sort((x,y)=>x.lastSeenSample-y.lastSeenSample)[0];if(expired){this.tracks.delete(expired.id);for(const channel of this.channels.values())channel.trackIds.delete(expired.id);}else return null;}
  return this._newTrack(ch,center,0,snrDb);
 }
 _analyze(ch,segmentI,segmentQ){
  const raw=ch.window.snapshot();if(raw.i.length<this.fftSize)return null;
  const signal=createSignal({i:raw.i,q:raw.q,sampleRate:this.channelSampleRate,source:"persistent-pfb-channel",metadata:{channelIndex:ch.channelIndex,channelizer:"polyphase-fft",rolling:true}});
  const analysis=analyzeSignal(signal,{registry:this.registry,fftSize:this.fftSize,classificationThreshold:this.classificationThreshold});
  const peakEmissions=detectIndependentEmissionPeaks(raw.i,raw.q,this.channelSampleRate,{fftSize:this.fftSize,maxEmissions:this.maxEmissionsPerChannel});
  const emissions=peakEmissions.length>1?peakEmissions:analysis.detection.signals.slice(0,this.maxEmissionsPerChannel);
  const detected=emissions.length>0,confidence=detected?clamp(Math.max(...emissions.map(e=>e.confidence??0)),0,1):0;
  ch.lastAnalysis=analysis;this.analysisCount++;this._pushHistory(ch,confidence);
  const used=new Set(),results=[],separatedStreams=[];
  if(detected){
   ch.missCount=0;ch.hitCount++;
   if(emissions.length===1&&analysis.carrier.coherence>=.55){
    ch.frequencyEstimateHz=analysis.carrier.offsetHz;
    ch.corrector.setOffset(wrapFrequency(ch.corrector.offsetHz+ch.frequencyEstimateHz*this.frequencyUpdate,this.channelSampleRate));
   }
   for(const emission of emissions){
    const center=this._absoluteCenter(ch,emission),snrDb=emission.snrDb??-Infinity;
    const track=this._findTrack(ch,center,snrDb,used);if(!track)continue;used.add(track.id);
    const elapsed=Math.max(1,this.totalInputSamples-track.lastCenterSample);
    const rate=(center-track.absoluteCenterOffsetHz)/elapsed;
    track.frequencyRateHzPerSample=clamp((track.frequencyRateHzPerSample??0)*.65+rate*.35,-this.channelSampleRate/this.analysisHop,this.channelSampleRate/this.analysisHop);
    track.absoluteCenterOffsetHz=center;track.lastCenterSample=this.totalInputSamples;track.confidence=clamp(emission.confidence??0,0,1);track.snrDb=snrDb;
    track.missCount=0;track.lastSeenSample=this.totalInputSamples;
    if(track.state==="lost"||track.state==="reacquiring"){track.reacquireHits++;track.state=track.reacquireHits>=this.reacquireAfter?"tracking":"reacquiring";}
    else track.state=ch.hitCount>=this.reacquireAfter?"tracking":"acquiring";
    track.frequencyCorrectionHz=ch.corrector.offsetHz;track.carrierPhase=ch.corrector.phase;
    track.confidenceHistory[track.historyHead]=track.confidence;track.historyHead=(track.historyHead+1)%this.historyLength;track.historyCount=Math.min(this.historyLength,track.historyCount+1);
    const residual=wrapFrequency(emission.centerOffsetHz??0,this.channelSampleRate),bandwidth=clamp(emission.bandwidthHz??this.channelSampleRate*.15,this.channelSampleRate*.02,this.channelSampleRate*.85);
    if(!track.separator){track.separator=new ComplexEmissionSeparator(this.channelSampleRate,{centerOffsetHz:residual,bandwidthHz:bandwidth,taps:65});}
    else{track.separator.setCenterOffset(residual);if(Math.abs(track.separator.bandwidthHz-bandwidth)>this.channelSampleRate*.02)track.separator.setBandwidth(bandwidth);}
    const separated=track.separator.process(segmentI,segmentQ);
    track.separatedWindow.push(separated.i,separated.q);
    track.separation={state:"separated",samples:track.separatedWindow.count,delaySamples:separated.delaySamples,bandwidthHz:separated.bandwidthHz};
    let independent=null;
    if(track.separatedWindow.count>=this.fftSize){
     const window=track.separatedWindow.snapshot(),separatedSignal=createSignal({i:window.i,q:window.q,sampleRate:this.channelSampleRate,source:"aurora-separated-emission",metadata:{channelIndex:ch.channelIndex,trackId:track.id,centerOffsetHz:center}});
     independent=analyzeSignal(separatedSignal,{registry:this.registry,fftSize:this.fftSize,classificationThreshold:this.classificationThreshold});
     track.lastEmissionAnalysis=independent;
    }
    const sync=independent?.synchronization??{};
    if(sync.carrierLocked||sync.timingLocked){track.synchronization.carrierLocked ||= Boolean(sync.carrierLocked);track.synchronization.timingLocked ||= Boolean(sync.timingLocked);track.synchronization.holdover=0;}
    const rateHz=independent?.timing?.symbolRateHz;
    if(this.timingRecoveryEnabled&&independent?.timing?.confidence>=.65&&rateHz>0&&this.channelSampleRate/rateHz>2){
     const sps=this.channelSampleRate/rateHz;
     if(!track.timingLoop||Math.abs(track.timingLoop.nominal-sps)>.03*sps){track.matchedFilter=new ComplexMatchedFilter(designRootRaisedCosine(sps,{rolloff:this.rolloff}));track.timingLoop=new GardnerTimingRecovery(sps);track.timingSymbols=0;}
    }
    if(track.timingLoop&&track.matchedFilter){const filtered=track.matchedFilter.process(separated.i,separated.q);let pos=0;while(pos<filtered.i.length){const out=track.timingLoop.push(filtered.i.subarray(pos),filtered.q.subarray(pos));pos+=out.acceptedSamples;track.timingSymbols+=out.i.length;if(!out.acceptedSamples)throw new Error("Per-track timing loop stalled");}}
    const item={trackId:track.id,channelIndex:ch.channelIndex,centerFrequencyHz:center,centerOffsetHz:emission.centerOffsetHz,bandwidthHz:emission.bandwidthHz,snrDb,confidence:track.confidence,
     modulation:independent?.modulation??null,decoder:independent?.decoder??null,analysis:independent,separated:{i:separated.i,q:separated.q,sampleRate:this.channelSampleRate,delaySamples:separated.delaySamples}};
    results.push(item);separatedStreams.push(item);
   }
   if(results.length){ch.trackId=results[0].trackId;ch.lastTrackId=ch.trackId;ch.state=results[0].trackId?this.tracks.get(results[0].trackId).state:"searching";}
   const sync=analysis.synchronization??{};
   if(sync.carrierLocked||sync.timingLocked){ch.synchronization.carrierLocked ||= Boolean(sync.carrierLocked);ch.synchronization.timingLocked ||= Boolean(sync.timingLocked);ch.synchronization.holdover=0;}
   else if(ch.synchronization.carrierLocked||ch.synchronization.timingLocked)ch.synchronization.holdover++;
   if(ch.synchronization.holdover>this.lossAfter){ch.synchronization.carrierLocked=false;ch.synchronization.timingLocked=false;}
   ch.synchronization.state=ch.synchronization.carrierLocked||ch.synchronization.timingLocked?(ch.synchronization.holdover?"holdover":"locked"):"unlocked";
  }else{
   ch.hitCount=0;ch.missCount++;ch.synchronization.holdover++;
   if(ch.synchronization.holdover>this.lossAfter){ch.synchronization.carrierLocked=false;ch.synchronization.timingLocked=false;ch.synchronization.state="unlocked";}
   else if(ch.synchronization.carrierLocked||ch.synchronization.timingLocked)ch.synchronization.state="holdover";
  }
  for(const id of [...ch.trackIds]){
   const track=this.tracks.get(id);if(!track) {ch.trackIds.delete(id);continue;}
   if(!used.has(id)){track.missCount++;if(track.missCount>=this.lossAfter){track.state="lost";track.reacquireHits=0;ch.trackIds.delete(id);if(ch.trackId===id)ch.trackId=null;}else if(track.state!=="lost")track.state="holdover";}
  }
  if(!ch.trackId){const survivor=[...ch.trackIds].map(id=>this.tracks.get(id)).filter(t=>t&&t.state!=="lost").sort((a,b)=>b.snrDb-a.snrDb)[0];if(survivor)ch.trackId=survivor.id;}
  if(!ch.trackId&&ch.state!=="handoff")ch.state=detected?"searching":"lost";
  const primary=results[0]??null;
  return {channelIndex:ch.channelIndex,trackId:ch.trackId??ch.lastTrackId,state:ch.state,sampleCount:raw.i.length,confidence,snrDb:primary?.snrDb??-Infinity,
   absoluteCenterOffsetHz:primary?.centerFrequencyHz??null,emissions:results,modulation:primary?.modulation??analysis.modulation,decoder:primary?.decoder??analysis.decoder,
   synchronization:{...ch.synchronization},analysis,separatedStreams};
 }
 configureTiming(channelIndex,symbolRateHz,{rolloff=this.rolloff,proportionalGain=.01,integralGain=.0001}={}){
  const ch=this.channels.get(channelIndex);if(!ch)throw new RangeError("Unknown channel index");
  if(!Number.isFinite(symbolRateHz)||symbolRateHz<=0||symbolRateHz>=this.channelSampleRate/2)throw new RangeError("Symbol rate must be positive and below half the channel sample rate");
  const sps=this.channelSampleRate/symbolRateHz;if(sps<=2)throw new RangeError("Gardner timing recovery requires >2 samples per symbol");
  if(!ch.timingLoop||Math.abs(ch.timingLoop.nominal-sps)>.1*sps){ch.matchedFilter=new ComplexMatchedFilter(designRootRaisedCosine(sps,{rolloff}));ch.timingLoop=new GardnerTimingRecovery(sps,{proportionalGain,integralGain});ch.timingSymbols=0;}
  for(const id of ch.trackIds){const track=this.tracks.get(id);if(track){track.matchedFilter=cloneMatchedFilter(ch.matchedFilter);track.timingLoop=cloneTimingLoop(ch.timingLoop);track.timingSymbols=ch.timingSymbols;}}
  return {channelIndex,symbolRateHz,samplesPerSymbol:sps,enabled:true};
 }
 handoffTrack(trackId,targetChannelIndex,{absoluteCenterOffsetHz=null,reason="manual"}={}){
  const track=this.tracks.get(trackId),target=this.channels.get(targetChannelIndex);
  if(!track||!target)throw new RangeError("Unknown track or target channel");

  const source=this.channels.get(track.channelIndex),distance=Math.min((targetChannelIndex-track.channelIndex+this.numChannels)%this.numChannels,(track.channelIndex-targetChannelIndex+this.numChannels)%this.numChannels);
  if(distance!==1)throw new RangeError("Signal handoff is restricted to adjacent PFB bins");
  const sourceCarrierPhase=source?.corrector.phase??target.corrector.phase;
  if(source){const sourceCenter=binCenter(source.channelIndex,this.numChannels,this.sampleRate),targetCenter=binCenter(targetChannelIndex,this.numChannels,this.sampleRate),offsetShift=sourceCenter-targetCenter;target.corrector.phase=sourceCarrierPhase;target.corrector.setOffset(wrapFrequency(source.corrector.offsetHz+offsetShift,this.channelSampleRate));target.frequencyEstimateHz=wrapFrequency(source.frequencyEstimateHz+offsetShift,this.channelSampleRate);target.synchronization={...source.synchronization};target.matchedFilter=source.matchedFilter??track.matchedFilter??target.matchedFilter;target.timingLoop=source.timingLoop??track.timingLoop??target.timingLoop;target.timingSymbols=track.timingSymbols??source.timingSymbols??target.timingSymbols;source.matchedFilter=null;source.timingLoop=null;source.timingSymbols=0;source.trackIds.delete(track.id);source.lastTrackId=track.id;if(source.trackId===track.id)source.trackId=[...source.trackIds][0]??null;source.state=source.trackIds.size?"tracking":"handoff";}
  target.trackIds.add(track.id);target.trackId=track.id;target.lastTrackId=track.id;target.state="reacquiring";target.hitCount=0;target.missCount=0;
  track.channelIndex=targetChannelIndex;track.state="reacquiring";track.reacquireHits=0;
  if(Number.isFinite(absoluteCenterOffsetHz))track.absoluteCenterOffsetHz=absoluteCenterOffsetHz;
  track.carrierPhase=target.corrector.phase;track.frequencyCorrectionHz=target.corrector.offsetHz;track.synchronization={...target.synchronization};
  const event={trackId:track.id,fromChannel:source?.channelIndex??null,toChannel:targetChannelIndex,reason,sampleIndex:this.totalInputSamples,
   absoluteCenterOffsetHz:Number.isFinite(absoluteCenterOffsetHz)?absoluteCenterOffsetHz:track.absoluteCenterOffsetHz,
   sourceCarrierPhase,carrierPhase:target.corrector.phase,phaseContinuityErrorRad:Math.atan2(Math.sin(target.corrector.phase-sourceCarrierPhase),Math.cos(target.corrector.phase-sourceCarrierPhase)),
   timingRetained:Boolean(track.timingLoop??target.timingLoop),timingState:(track.timingLoop??target.timingLoop)?{estimatedSamplesPerSymbol:(track.timingLoop??target.timingLoop).omega,clockOffsetPpm:(track.timingLoop??target.timingLoop).clockOffsetPpm,recoveredSymbols:track.timingSymbols??target.timingSymbols}:null,
   synchronizationState:target.synchronization.state};
  this.handoffEvents.push(event);if(this.handoffEvents.length>this.maxHandoffEvents)this.handoffEvents.shift();
  return {...event,state:track.state};
 }
 pushProtocolBits(channelIndex,bits){
  if(!this.channels.has(channelIndex))throw new RangeError("Unknown channel index");
  if(!this.frameCollector)throw new Error("No frame collector is configured");
  const frameReports=this.frameCollector.pushBits(channelIndex,bits);
  return {channelIndex,frameReports,frameIntegrity:this.frameCollector.snapshot()};
 }
 push(channelFrames,{inputSamples=0}={}){
  if(!Array.isArray(channelFrames))throw new TypeError("channelFrames must be an array");if(!Number.isSafeInteger(inputSamples)||inputSamples<0)throw new RangeError("inputSamples must be non-negative");
  this.totalInputSamples+=inputSamples;const updates=[],frameReports=[],separatedStreams=[];
  for(const frame of channelFrames){const ch=this.channels.get(frame.channelIndex);if(!ch)continue;
   if(frame.sampleRate!==undefined&&Math.abs(frame.sampleRate-this.channelSampleRate)>1e-8)throw new RangeError("Channel sample rate mismatch");
   checkIq(frame.i,frame.q);
   if(this.frameCollector){const collected=this.frameCollector.push(frame.channelIndex,{i:frame.i,q:frame.q,sampleRate:frame.sampleRate??this.channelSampleRate});frameReports.push(...collected);}
   let pos=0;
   while(pos<frame.i.length){
    const take=Math.min(frame.i.length-pos,this.analysisHop-ch.samplesSinceAnalysis),end=pos+take;
    const corrected=ch.corrector.process(frame.i.subarray(pos,end),frame.q.subarray(pos,end));
    ch.window.push(corrected.i,corrected.q);ch.segmentI.set(corrected.i,ch.segmentCount);ch.segmentQ.set(corrected.q,ch.segmentCount);ch.segmentCount+=take;this.totalChannelSamples+=take;
    if(ch.timingLoop&&ch.matchedFilter){const filtered=ch.matchedFilter.process(corrected.i,corrected.q);let timingPos=0;while(timingPos<filtered.i.length){const out=ch.timingLoop.push(filtered.i.subarray(timingPos),filtered.q.subarray(timingPos));timingPos+=out.acceptedSamples;ch.timingSymbols+=out.i.length;if(!out.acceptedSamples)throw new Error("Per-channel timing loop stalled");}}
    pos=end;ch.samplesSinceAnalysis+=take;
    if(ch.samplesSinceAnalysis===this.analysisHop){ch.samplesSinceAnalysis=0;if(ch.window.count>=this.fftSize){const update=this._analyze(ch,ch.segmentI.subarray(0,ch.segmentCount),ch.segmentQ.subarray(0,ch.segmentCount));if(update){updates.push(update);separatedStreams.push(...update.separatedStreams);}}ch.segmentCount=0;}
   }
  }
  return {updates,channels:this.snapshot(),tracks:this.trackSnapshot(),totalInputSamples:this.totalInputSamples,totalChannelSamples:this.totalChannelSamples,
   analysisCount:this.analysisCount,handoffEvents:this.handoffEvents.slice(),frameReports,separatedStreams,frameIntegrity:this.frameCollector?.snapshot?.()??null,bufferedSamples:[...this.channels.values()].reduce((n,ch)=>n+ch.window.count,0),bufferCapacity:this.numChannels*this.windowSize,trackCount:this.tracks.size};
 }
 snapshot(){return [...this.channels.values()].map(ch=>({channelIndex:ch.channelIndex,trackId:ch.trackId??ch.lastTrackId,state:ch.state,bufferedSamples:ch.window.count,bufferCapacity:ch.window.capacity,
  trackCount:ch.trackIds.size,confidenceHistory:this._history(ch.confidenceHistory,ch.historyHead,ch.historyCount),frequencyCorrectionHz:ch.corrector.offsetHz,carrierPhase:ch.corrector.phase,
  timing:{enabled:Boolean(ch.timingLoop),recoveredSymbols:ch.timingSymbols,estimatedSamplesPerSymbol:ch.timingLoop?.omega??null,clockOffsetPpm:ch.timingLoop?.clockOffsetPpm??null,timingErrorRms:ch.timingLoop?.errorPower??null},synchronization:{...ch.synchronization},lastAnalysis:ch.lastAnalysis}));}
 trackSnapshot(){return [...this.tracks.values()].map(t=>({id:t.id,channelIndex:t.channelIndex,absoluteCenterOffsetHz:t.absoluteCenterOffsetHz,confidence:t.confidence,snrDb:t.snrDb,state:t.state,missCount:t.missCount,
  confidenceHistory:this._history(t.confidenceHistory,t.historyHead,t.historyCount),frequencyCorrectionHz:t.frequencyCorrectionHz,carrierPhase:t.carrierPhase,frequencyRateHzPerSample:t.frequencyRateHzPerSample,separation:{...t.separation},modulation:t.lastEmissionAnalysis?.modulation??null,decoder:t.lastEmissionAnalysis?.decoder??null,timing:{enabled:Boolean(t.timingLoop),recoveredSymbols:t.timingSymbols,estimatedSamplesPerSymbol:t.timingLoop?.omega??null},synchronization:{...t.synchronization}}));}
 reset(){for(const ch of this.channels.values()){ch.window.reset();ch.corrector.reset();ch.samplesSinceAnalysis=0;ch.segmentCount=0;ch.segmentI.fill(0);ch.segmentQ.fill(0);ch.trackIds.clear();ch.trackId=ch.lastTrackId=null;ch.hitCount=ch.missCount=0;ch.state="searching";ch.lastAnalysis=null;
  ch.confidenceHistory.fill(0);ch.historyHead=ch.historyCount=0;ch.synchronization={carrierLocked:false,timingLocked:false,state:"unlocked",holdover:0};ch.matchedFilter?.reset();ch.timingLoop?.reset();ch.matchedFilter=ch.timingLoop=null;ch.timingSymbols=0;ch.frequencyEstimateHz=0;}
  for(const track of this.tracks.values()){track.separatedWindow?.reset();track.separator?.reset();track.matchedFilter?.reset();track.timingLoop?.reset();}this.tracks.clear();this.handoffEvents.length=0;this.frameCollector?.reset?.();for(const ch of this.channels.values()){ch.pendingHandoffTrackId=null;ch.pendingHandoffHits=0;}this.nextTrack=1;this.analysisCount=0;this.totalInputSamples=this.totalChannelSamples=0;}
}
