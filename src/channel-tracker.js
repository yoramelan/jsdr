import { createSignal } from "./signal-model.js";
import { analyzeSignal } from "./uase.js";
import { FrequencyCorrector, ComplexMatchedFilter, GardnerTimingRecovery, designRootRaisedCosine } from "./channelizer.js";

const clamp=(x,a,b)=>Math.max(a,Math.min(b,x));
const binCenter=(k,m,fs)=>(k<=m/2?k:k-m)*fs/m;
const wrapFrequency=(hz,fs)=>((hz+fs/2)%fs+fs)%fs-fs/2;
function checkIq(i,q){if(!i||!q||i.length!==q.length)throw new RangeError("Channel I/Q lengths must match");for(let n=0;n<i.length;n++)if(!Number.isFinite(i[n])||!Number.isFinite(q[n]))throw new RangeError("Channel samples must be finite");}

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
  handoffAfter=2,handoffMarginDb=1.5,maxHandoffEvents=128,frameCollector=null}={}){
  if(!Number.isFinite(sampleRate)||sampleRate<=0||!Number.isSafeInteger(numChannels)||numChannels<4||(numChannels&(numChannels-1))!==0)throw new RangeError("Invalid sample rate or channel count");
  if(!Number.isSafeInteger(windowSize)||windowSize<fftSize||!Number.isSafeInteger(fftSize)||fftSize<64||(fftSize&(fftSize-1))!==0||!Number.isSafeInteger(analysisHop)||analysisHop<1)throw new RangeError("Invalid rolling analysis dimensions");
  if(!Number.isSafeInteger(historyLength)||historyLength<1||!Number.isSafeInteger(lossAfter)||lossAfter<1||!Number.isSafeInteger(reacquireAfter)||reacquireAfter<1||!Number.isSafeInteger(maxTracks)||maxTracks<1||!Number.isSafeInteger(handoffAfter)||handoffAfter<1||!Number.isSafeInteger(maxHandoffEvents)||maxHandoffEvents<1||!Number.isFinite(handoffMarginDb)||handoffMarginDb<0)throw new RangeError("Invalid tracking limits");
  this.sampleRate=sampleRate;this.numChannels=numChannels;this.channelSampleRate=sampleRate/numChannels;this.windowSize=windowSize;this.analysisHop=analysisHop;this.fftSize=fftSize;
  this.historyLength=historyLength;this.lossAfter=lossAfter;this.reacquireAfter=reacquireAfter;this.registry=registry;this.classificationThreshold=classificationThreshold;
  this.frequencyUpdate=clamp(frequencyUpdate,0,1);this.timingRecoveryEnabled=timingRecovery;this.rolloff=rolloff;this.maxTracks=maxTracks;
  this.handoffAfter=handoffAfter;this.handoffMarginDb=handoffMarginDb;this.maxHandoffEvents=maxHandoffEvents;this.handoffEvents=[];this.frameCollector=frameCollector;
  this.channels=new Map();this.tracks=new Map();this.nextTrack=1;this.analysisCount=0;this.totalInputSamples=0;this.totalChannelSamples=0;
  for(let k=0;k<numChannels;k++)this.channels.set(k,this._newChannel(k));
 }
 _newChannel(k){return {channelIndex:k,window:new BoundedIqWindow(this.windowSize),corrector:new FrequencyCorrector(this.channelSampleRate,0),samplesSinceAnalysis:0,
  trackId:null,lastTrackId:null,hitCount:0,missCount:0,pendingHandoffTrackId:null,pendingHandoffHits:0,state:"searching",lastAnalysis:null,confidenceHistory:new Float64Array(this.historyLength),historyHead:0,historyCount:0,
  synchronization:{carrierLocked:false,timingLocked:false,state:"unlocked",holdover:0},matchedFilter:null,timingLoop:null,timingSymbols:0,frequencyEstimateHz:0};}
 _pushHistory(ch,v){ch.confidenceHistory[ch.historyHead]=v;ch.historyHead=(ch.historyHead+1)%this.historyLength;ch.historyCount=Math.min(this.historyLength,ch.historyCount+1);}
 _history(values,head,count){const out=[];for(let n=0;n<count;n++)out.push(values[(head-count+n+this.historyLength)%this.historyLength]);return out;}
 _newTrack(ch,center,confidence,snrDb){const track={id:`aurora-track-${this.nextTrack++}`,channelIndex:ch.channelIndex,absoluteCenterOffsetHz:center,confidence,snrDb,state:"acquiring",
  missCount:0,reacquireHits:1,lastSeenSample:this.totalInputSamples,frequencyCorrectionHz:ch.corrector.offsetHz,carrierPhase:ch.corrector.phase,
  confidenceHistory:new Float64Array(this.historyLength),historyHead:0,historyCount:0,synchronization:{carrierLocked:false,timingLocked:false,state:"unlocked"}};
  this.tracks.set(track.id,track);ch.trackId=track.id;ch.lastTrackId=track.id;return track;}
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
 _findTrack(ch,center,snrDb){
  const tolerance=Math.max(8,this.sampleRate/this.numChannels*.12);
  let own=ch.trackId?this.tracks.get(ch.trackId):null;
  if(!own&&ch.lastTrackId)own=this.tracks.get(ch.lastTrackId)??null;
  let adjacent=null,bestDistance=Infinity;
  for(const candidate of this.tracks.values()){
   if(candidate.channelIndex===ch.channelIndex||candidate.state==="merged"||candidate.missCount>this.lossAfter+2)continue;
   const bins=Math.min((candidate.channelIndex-ch.channelIndex+this.numChannels)%this.numChannels,(ch.channelIndex-candidate.channelIndex+this.numChannels)%this.numChannels);
   if(bins>1)continue;
   const distance=Math.abs(candidate.absoluteCenterOffsetHz-center);
   if(distance<=tolerance&&distance<bestDistance){bestDistance=distance;adjacent=candidate;}
  }
  let track=own;
  const ownDistance=own?Math.abs(own.absoluteCenterOffsetHz-center):Infinity;
  const preferAdjacent=adjacent&&(!own||own.state==="lost"||ownDistance>tolerance||(adjacent.id<own.id&&bestDistance<=tolerance));
  if(preferAdjacent){
   if(own&&own.id!==adjacent.id){own.state="merged";own.missCount=this.lossAfter;ch.lastTrackId=own.id;ch.trackId=null;}
   track=adjacent;
  }
  if(track&&track.channelIndex!==ch.channelIndex){
   const old=this.channels.get(track.channelIndex);
   if(old){
    const sourceLost=old.missCount>=this.handoffAfter||old.state==="lost";
    const targetClearlyStronger=snrDb>=(track.snrDb??-Infinity)+this.handoffMarginDb;
    if(!sourceLost&&!targetClearlyStronger){ch.pendingHandoffTrackId=track.id;ch.pendingHandoffHits=0;return null;}
    if(ch.pendingHandoffTrackId===track.id)ch.pendingHandoffHits++;else{ch.pendingHandoffTrackId=track.id;ch.pendingHandoffHits=1;}
    if(ch.pendingHandoffHits<this.handoffAfter)return null;
    this.handoffTrack(track.id,ch.channelIndex,{absoluteCenterOffsetHz:center,reason:"automatic"});
    ch.pendingHandoffTrackId=null;ch.pendingHandoffHits=0;
   }else return null;
  }
  if(track)return track;
  if(this.tracks.size>=this.maxTracks){const expired=[...this.tracks.values()].filter(x=>x.state==="lost"||x.state==="merged").sort((a,b)=>a.lastSeenSample-b.lastSeenSample)[0];if(expired)this.tracks.delete(expired.id);else return null;}
  return this._newTrack(ch,center,0,snrDb);
 }
 _analyze(ch){
  const raw=ch.window.snapshot();if(raw.i.length<this.fftSize)return null;
  const signal=createSignal({i:raw.i,q:raw.q,sampleRate:this.channelSampleRate,source:"persistent-pfb-channel",metadata:{channelIndex:ch.channelIndex,channelizer:"polyphase-fft",rolling:true}});
  const analysis=analyzeSignal(signal,{registry:this.registry,fftSize:this.fftSize,classificationThreshold:this.classificationThreshold});
  const emission=analysis.detection.signalCount?analysis.detection.signals.slice().sort((a,b)=>(b.snrDb??0)-(a.snrDb??0))[0]:null;
  const detected=Boolean(emission),confidence=detected?clamp(Math.max(emission.confidence??0,analysis.modulation.confidence??0),0,1):0,snrDb=emission?.snrDb??-Infinity;
  ch.lastAnalysis=analysis;this.analysisCount++;this._pushHistory(ch,confidence);
  if(detected){
   ch.missCount=0;ch.hitCount++;const center=this._absoluteCenter(ch,emission);
   if(analysis.carrier.coherence>=.55)ch.frequencyEstimateHz=analysis.carrier.offsetHz;
   ch.corrector.setOffset(wrapFrequency(ch.corrector.offsetHz+ch.frequencyEstimateHz*this.frequencyUpdate,this.channelSampleRate));
   const track=this._findTrack(ch,center,snrDb);
   if(track){
    track.absoluteCenterOffsetHz=center;track.confidence=confidence;track.snrDb=snrDb;track.missCount=0;track.lastSeenSample=this.totalInputSamples;
    track.frequencyCorrectionHz=ch.corrector.offsetHz;track.carrierPhase=ch.corrector.phase;
    if(track.state==="lost"||track.state==="reacquiring"){track.reacquireHits++;track.state=track.reacquireHits>=this.reacquireAfter?"tracking":"reacquiring";}
    else track.state=ch.hitCount>=this.reacquireAfter?"tracking":"acquiring";
    ch.trackId=track.id;ch.lastTrackId=track.id;ch.state=track.state;
    track.confidenceHistory[track.historyHead]=confidence;track.historyHead=(track.historyHead+1)%this.historyLength;track.historyCount=Math.min(this.historyLength,track.historyCount+1);
    const sync=analysis.synchronization??{};
    if(sync.carrierLocked||sync.timingLocked){ch.synchronization.carrierLocked ||= Boolean(sync.carrierLocked);ch.synchronization.timingLocked ||= Boolean(sync.timingLocked);ch.synchronization.holdover=0;}
    else if(ch.synchronization.carrierLocked||ch.synchronization.timingLocked)ch.synchronization.holdover++;
    if(ch.synchronization.holdover>this.lossAfter){ch.synchronization.carrierLocked=false;ch.synchronization.timingLocked=false;}
    ch.synchronization.state=ch.synchronization.carrierLocked||ch.synchronization.timingLocked?(ch.synchronization.holdover?"holdover":"locked"):"unlocked";
    track.synchronization={...ch.synchronization};
    const rate=analysis.timing?.symbolRateHz;
    if(this.timingRecoveryEnabled&&analysis.timing?.confidence>=.65&&rate>0&&this.channelSampleRate/rate>2){
     const sps=this.channelSampleRate/rate;
     if(!ch.timingLoop||Math.abs(ch.timingLoop.nominal-sps)>.03*sps){ch.matchedFilter=new ComplexMatchedFilter(designRootRaisedCosine(sps,{rolloff:this.rolloff}));ch.timingLoop=new GardnerTimingRecovery(sps);ch.timingSymbols=0;}
    }
   }
  }else{
   ch.hitCount=0;ch.missCount++;ch.synchronization.holdover++;
   if(ch.synchronization.holdover>this.lossAfter){ch.synchronization.carrierLocked=false;ch.synchronization.timingLocked=false;ch.synchronization.state="unlocked";}
   else if(ch.synchronization.carrierLocked||ch.synchronization.timingLocked)ch.synchronization.state="holdover";
   if(ch.trackId){const track=this.tracks.get(ch.trackId);if(track){track.missCount++;if(track.missCount>=this.lossAfter){track.state="lost";track.reacquireHits=0;ch.state="lost";ch.lastTrackId=track.id;ch.trackId=null;}else ch.state="holdover";}}
   else if(ch.state!=="handoff")ch.state="searching";
  }
  return {channelIndex:ch.channelIndex,trackId:ch.trackId??ch.lastTrackId,state:ch.state,sampleCount:raw.i.length,confidence,snrDb,
   absoluteCenterOffsetHz:emission?this._absoluteCenter(ch,emission):null,
   modulation:analysis.modulation,decoder:analysis.decoder,synchronization:{...ch.synchronization},analysis};
 }
 configureTiming(channelIndex,symbolRateHz,{rolloff=this.rolloff,proportionalGain=.01,integralGain=.0001}={}){
  const ch=this.channels.get(channelIndex);if(!ch)throw new RangeError("Unknown channel index");
  if(!Number.isFinite(symbolRateHz)||symbolRateHz<=0||symbolRateHz>=this.channelSampleRate/2)throw new RangeError("Symbol rate must be positive and below half the channel sample rate");
  const sps=this.channelSampleRate/symbolRateHz;if(sps<=2)throw new RangeError("Gardner timing recovery requires >2 samples per symbol");
  if(!ch.timingLoop||Math.abs(ch.timingLoop.nominal-sps)>.1*sps){ch.matchedFilter=new ComplexMatchedFilter(designRootRaisedCosine(sps,{rolloff}));ch.timingLoop=new GardnerTimingRecovery(sps,{proportionalGain,integralGain});ch.timingSymbols=0;}
  return {channelIndex,symbolRateHz,samplesPerSymbol:sps,enabled:true};
 }
 handoffTrack(trackId,targetChannelIndex,{absoluteCenterOffsetHz=null,reason="manual"}={}){
  const track=this.tracks.get(trackId),target=this.channels.get(targetChannelIndex);
  if(!track||!target)throw new RangeError("Unknown track or target channel");
  if(target.trackId&&target.trackId!==trackId&&this.tracks.get(target.trackId)?.state!=="lost")throw new Error("Target channel already owns an active track");
  const source=this.channels.get(track.channelIndex),distance=Math.min((targetChannelIndex-track.channelIndex+this.numChannels)%this.numChannels,(track.channelIndex-targetChannelIndex+this.numChannels)%this.numChannels);
  if(distance!==1)throw new RangeError("Signal handoff is restricted to adjacent PFB bins");
  const sourceCarrierPhase=source?.corrector.phase??target.corrector.phase;
  if(source){const sourceCenter=binCenter(source.channelIndex,this.numChannels,this.sampleRate),targetCenter=binCenter(targetChannelIndex,this.numChannels,this.sampleRate),offsetShift=sourceCenter-targetCenter;target.corrector.phase=sourceCarrierPhase;target.corrector.setOffset(wrapFrequency(source.corrector.offsetHz+offsetShift,this.channelSampleRate));target.frequencyEstimateHz=wrapFrequency(source.frequencyEstimateHz+offsetShift,this.channelSampleRate);target.synchronization={...source.synchronization};target.matchedFilter=source.matchedFilter;target.timingLoop=source.timingLoop;target.timingSymbols=source.timingSymbols;source.matchedFilter=null;source.timingLoop=null;source.timingSymbols=0;source.lastTrackId=track.id;source.trackId=null;source.state="handoff";}
  target.trackId=track.id;target.lastTrackId=track.id;target.state="reacquiring";target.hitCount=0;target.missCount=0;
  track.channelIndex=targetChannelIndex;track.state="reacquiring";track.reacquireHits=0;
  if(Number.isFinite(absoluteCenterOffsetHz))track.absoluteCenterOffsetHz=absoluteCenterOffsetHz;
  track.carrierPhase=target.corrector.phase;track.frequencyCorrectionHz=target.corrector.offsetHz;track.synchronization={...target.synchronization};
  const event={trackId:track.id,fromChannel:source?.channelIndex??null,toChannel:targetChannelIndex,reason,sampleIndex:this.totalInputSamples,
   absoluteCenterOffsetHz:Number.isFinite(absoluteCenterOffsetHz)?absoluteCenterOffsetHz:track.absoluteCenterOffsetHz,
   sourceCarrierPhase,carrierPhase:target.corrector.phase,phaseContinuityErrorRad:Math.atan2(Math.sin(target.corrector.phase-sourceCarrierPhase),Math.cos(target.corrector.phase-sourceCarrierPhase)),
   timingRetained:Boolean(target.timingLoop),timingState:target.timingLoop?{estimatedSamplesPerSymbol:target.timingLoop.omega,clockOffsetPpm:target.timingLoop.clockOffsetPpm,recoveredSymbols:target.timingSymbols}:null,
   synchronizationState:target.synchronization.state};
  this.handoffEvents.push(event);if(this.handoffEvents.length>this.maxHandoffEvents)this.handoffEvents.shift();
  return {...event,state:track.state};
 }
 push(channelFrames,{inputSamples=0}={}){
  if(!Array.isArray(channelFrames))throw new TypeError("channelFrames must be an array");if(!Number.isSafeInteger(inputSamples)||inputSamples<0)throw new RangeError("inputSamples must be non-negative");
  this.totalInputSamples+=inputSamples;const updates=[],frameReports=[];
  for(const frame of channelFrames){const ch=this.channels.get(frame.channelIndex);if(!ch)continue;
   if(frame.sampleRate!==undefined&&Math.abs(frame.sampleRate-this.channelSampleRate)>1e-8)throw new RangeError("Channel sample rate mismatch");
   checkIq(frame.i,frame.q);
   if(this.frameCollector){const collected=this.frameCollector.push(frame.channelIndex,{i:frame.i,q:frame.q,sampleRate:frame.sampleRate??this.channelSampleRate});frameReports.push(...collected);}
   let pos=0;
   while(pos<frame.i.length){
    const take=Math.min(frame.i.length-pos,this.analysisHop-ch.samplesSinceAnalysis),end=pos+take;
    const corrected=ch.corrector.process(frame.i.subarray(pos,end),frame.q.subarray(pos,end));
    ch.window.push(corrected.i,corrected.q);this.totalChannelSamples+=take;
    if(ch.timingLoop&&ch.matchedFilter){const filtered=ch.matchedFilter.process(corrected.i,corrected.q);let timingPos=0;while(timingPos<filtered.i.length){const out=ch.timingLoop.push(filtered.i.subarray(timingPos),filtered.q.subarray(timingPos));timingPos+=out.acceptedSamples;ch.timingSymbols+=out.i.length;if(!out.acceptedSamples)throw new Error("Per-channel timing loop stalled");}}
    pos=end;ch.samplesSinceAnalysis+=take;
    if(ch.samplesSinceAnalysis===this.analysisHop){ch.samplesSinceAnalysis=0;if(ch.window.count>=this.fftSize){const update=this._analyze(ch);if(update)updates.push(update);}}
   }
  }
  return {updates,channels:this.snapshot(),tracks:this.trackSnapshot(),totalInputSamples:this.totalInputSamples,totalChannelSamples:this.totalChannelSamples,
   analysisCount:this.analysisCount,handoffEvents:this.handoffEvents.slice(),frameReports,frameIntegrity:this.frameCollector?.snapshot?.()??null,bufferedSamples:[...this.channels.values()].reduce((n,ch)=>n+ch.window.count,0),bufferCapacity:this.numChannels*this.windowSize,trackCount:this.tracks.size};
 }
 snapshot(){return [...this.channels.values()].map(ch=>({channelIndex:ch.channelIndex,trackId:ch.trackId??ch.lastTrackId,state:ch.state,bufferedSamples:ch.window.count,bufferCapacity:ch.window.capacity,
  confidenceHistory:this._history(ch.confidenceHistory,ch.historyHead,ch.historyCount),frequencyCorrectionHz:ch.corrector.offsetHz,carrierPhase:ch.corrector.phase,
  timing:{enabled:Boolean(ch.timingLoop),recoveredSymbols:ch.timingSymbols,estimatedSamplesPerSymbol:ch.timingLoop?.omega??null,clockOffsetPpm:ch.timingLoop?.clockOffsetPpm??null,timingErrorRms:ch.timingLoop?.errorPower??null},synchronization:{...ch.synchronization},lastAnalysis:ch.lastAnalysis}));}
 trackSnapshot(){return [...this.tracks.values()].map(t=>({id:t.id,channelIndex:t.channelIndex,absoluteCenterOffsetHz:t.absoluteCenterOffsetHz,confidence:t.confidence,snrDb:t.snrDb,state:t.state,missCount:t.missCount,
  confidenceHistory:this._history(t.confidenceHistory,t.historyHead,t.historyCount),frequencyCorrectionHz:t.frequencyCorrectionHz,carrierPhase:t.carrierPhase,synchronization:{...t.synchronization}}));}
 reset(){for(const ch of this.channels.values()){ch.window.reset();ch.corrector.reset();ch.samplesSinceAnalysis=0;ch.trackId=ch.lastTrackId=null;ch.hitCount=ch.missCount=0;ch.state="searching";ch.lastAnalysis=null;
  ch.confidenceHistory.fill(0);ch.historyHead=ch.historyCount=0;ch.synchronization={carrierLocked:false,timingLocked:false,state:"unlocked",holdover:0};ch.matchedFilter?.reset();ch.timingLoop?.reset();ch.matchedFilter=ch.timingLoop=null;ch.timingSymbols=0;ch.frequencyEstimateHz=0;}
  this.tracks.clear();this.handoffEvents.length=0;this.frameCollector?.reset?.();for(const ch of this.channels.values()){ch.pendingHandoffTrackId=null;ch.pendingHandoffHits=0;}this.nextTrack=1;this.analysisCount=0;this.totalInputSamples=this.totalChannelSamples=0;}
}
