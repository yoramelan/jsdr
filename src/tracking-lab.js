/** Deterministic block-invariant IQ source for moving-channel tracking experiments. */
function fraction(x){return x-Math.floor(x);}
function noiseAt(sample,seed){return 2*fraction(Math.sin((sample+seed*104729)*12.9898)*43758.5453123)-1;}

/**
 * Generate a frequency-swept complex tone with deterministic noise, optional
 * fading/dropout and an independent interferer. Absolute sample indexing makes
 * adjacent calls identical to slicing one large call.
 */
export function generateMovingSignalBlock({startSample=0,sampleCount,sampleRate=8192,startFrequencyHz=1280,sweepHzPerSecond=180,
 amplitude=.8,noiseRms=.002,seed=17,fadeStartSample=null,fadeEndSample=null,minimumFade=.08,
 dropoutIntervals=[],interferer=null}={}){
 if(!Number.isSafeInteger(startSample)||startSample<0||!Number.isSafeInteger(sampleCount)||sampleCount<0||!Number.isFinite(sampleRate)||sampleRate<=0||
  !Number.isFinite(startFrequencyHz)||!Number.isFinite(sweepHzPerSecond)||!Number.isFinite(amplitude)||amplitude<0||!Number.isFinite(noiseRms)||noiseRms<0||
  !Number.isFinite(minimumFade)||minimumFade<0||minimumFade>1||!Array.isArray(dropoutIntervals))throw new RangeError("Invalid moving-signal laboratory parameters");
 const i=new Float64Array(sampleCount),q=new Float64Array(sampleCount),phaseAt=n=>2*Math.PI*(startFrequencyHz*n/sampleRate+.5*sweepHzPerSecond*(n/sampleRate)**2);
 const dropouts=dropoutIntervals;
 for(let k=0;k<sampleCount;k++){
  const n=startSample+k,time=n/sampleRate,frequency=startFrequencyHz+sweepHzPerSecond*time;
  let envelope=amplitude;
  if(fadeStartSample!==null&&fadeEndSample!==null&&fadeEndSample>fadeStartSample){
   if(n>=fadeStartSample&&n<=fadeEndSample){const x=(n-fadeStartSample)/(fadeEndSample-fadeStartSample);envelope*=1-(1-minimumFade)*Math.sin(Math.PI*x)**2;}
  }
  if(dropouts.some(([a,b])=>n>=a&&n<b))envelope=0;
  let re=0,im=0;
  if(envelope){const p=phaseAt(n);re=envelope*Math.cos(p);im=envelope*Math.sin(p);}
  if(interferer){const p=2*Math.PI*interferer.frequencyHz*n/sampleRate+(interferer.phase??0),a=interferer.amplitude??.2;re+=a*Math.cos(p);im+=a*Math.sin(p);}
  const noise=noiseRms/Math.SQRT2;re+=noise*noiseAt(n,seed);im+=noise*noiseAt(n,seed+1);
  i[k]=re;q[k]=im;
 }
 return {i,q,startSample,sampleRate,frequencyStartHz:startFrequencyHz+sweepHzPerSecond*startSample/sampleRate,
  frequencyEndHz:startFrequencyHz+sweepHzPerSecond*(startSample+sampleCount)/sampleRate};
}

/** Bounded deterministic sweep runner; consumes arbitrary block sizes and retries PFB backpressure. */
export function runMovingSignalBlocks({channelizer,analyzer,sampleCount,startSample=0,blockSizes=[257,1021,73,509],signal={}}={}){
 if(!channelizer||!analyzer||!Number.isSafeInteger(sampleCount)||sampleCount<0||!Number.isSafeInteger(startSample)||startSample<0||!Array.isArray(blockSizes)||!blockSizes.length||blockSizes.some(n=>!Number.isSafeInteger(n)||n<1))throw new TypeError("Invalid moving-signal runner configuration");
 let sample=startSample,block=0,accepted=0,channelSamples=0;const endSample=startSample+sampleCount,updates=[];
 while(sample<endSample){
  const count=Math.min(blockSizes[block++%blockSizes.length],endSample-sample);
  const vector=generateMovingSignalBlock({...signal,startSample:sample,sampleCount:count,sampleRate:channelizer.sampleRate});
  let offset=0;
  while(offset<count){
   const result=channelizer.push(vector.i.subarray(offset),vector.q.subarray(offset));
   if(!result.acceptedSamples)throw new Error("Moving-signal PFB backpressure made no progress");
   offset+=result.acceptedSamples;sample+=result.acceptedSamples;accepted+=result.acceptedSamples;
   channelSamples+=result.channels.reduce((sum,frame)=>sum+frame.i.length,0);
   const report=analyzer.push(result.channels,{inputSamples:result.acceptedSamples});updates.push(...report.updates);
  }
 }
 return {sampleCount:accepted,channelSamples,updates,tracks:analyzer.trackSnapshot(),handoffs:analyzer.handoffEvents.slice(),channels:analyzer.snapshot()};
}
