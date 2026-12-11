import test from "node:test";
import assert from "node:assert/strict";
import { PolyphaseChannelizer } from "../src/channelizer.js";
import { PersistentChannelAnalyzer } from "../src/channel-tracker.js";
import { generateMovingSignalBlock, runMovingSignalBlocks } from "../src/tracking-lab.js";

test("moving sweep crosses a real PFB boundary and triggers automatic stable-ID handoff",()=>{
 const fs=8192,bank=new PolyphaseChannelizer(fs,{numChannels:8,tapsPerPhase:20,maxFramesPerPush:64});
 const monitor=new PersistentChannelAnalyzer(fs,{numChannels:8,windowSize:512,analysisHop:64,fftSize:128,historyLength:16,
  lossAfter:3,reacquireAfter:2,handoffAfter:2,handoffMarginDb:1.5,classificationThreshold:.4,timingRecovery:false});
 monitor.configureTiming(1,128);
 const result=runMovingSignalBlocks({channelizer:bank,analyzer:monitor,sampleCount:32768,blockSizes:[1,19,257,1021,73,509],
  signal:{startFrequencyHz:1280,sweepHzPerSecond:180,amplitude:.85,noiseRms:.001,seed:77}});
 assert.equal(result.sampleCount,32768);
 assert.ok(result.handoffs.some(e=>e.reason==="automatic"&&e.fromChannel===1&&e.toChannel===2),
  `the live PFB/UASE path must hand channel 1 to 2; events=${JSON.stringify(result.handoffs)} tracks=${JSON.stringify(result.tracks.map(x=>({id:x.id,ch:x.channelIndex,state:x.state,center:x.absoluteCenterOffsetHz,snr:x.snrDb,miss:x.missCount})))} detections=${JSON.stringify(result.updates.filter(x=>x.confidence>.1).map(x=>({ch:x.channelIndex,state:x.state,center:x.absoluteCenterOffsetHz,snr:x.snrDb,confidence:x.confidence})))}`);
 const automatic=result.handoffs.filter(e=>e.reason==="automatic");
 assert.ok(automatic.every(e=>e.trackId&&Number.isFinite(e.absoluteCenterOffsetHz)));
 assert.ok(automatic.every(e=>e.timingRetained&&Number.isFinite(e.timingState?.estimatedSamplesPerSymbol)),"automatic handoff must retain the configured timing loop");
 assert.ok(automatic.every(e=>Math.abs(e.phaseContinuityErrorRad)<1e-12),"automatic handoff must report continuous NCO phase");
 const ids=new Set(automatic.map(e=>e.trackId));assert.ok(ids.size>=1);
});

test("moving-signal generator is block-invariant and composes fading, dropout, noise and an adjacent interferer",()=>{
 const options={sampleRate:8192,startFrequencyHz:1200,sweepHzPerSecond:90,noiseRms:.01,seed:44,
  fadeStartSample:100,fadeEndSample:300,minimumFade:.2,dropoutIntervals:[[400,500]],interferer:{frequencyHz:2048,amplitude:.25}};
 const whole=generateMovingSignalBlock({...options,startSample:0,sampleCount:700});
 const a=generateMovingSignalBlock({...options,startSample:0,sampleCount:211});
 const b=generateMovingSignalBlock({...options,startSample:211,sampleCount:489});
 for(let n=0;n<211;n++){assert.equal(a.i[n],whole.i[n]);assert.equal(a.q[n],whole.q[n]);}
 for(let n=0;n<489;n++){assert.equal(b.i[n],whole.i[n+211]);assert.equal(b.q[n],whole.q[n+211]);}
 assert.ok(whole.i.slice(400,500).some(x=>Math.abs(x)>0),"interferer remains present during desired-signal dropout");
});

test("fade and dropout produce explicit loss then same-identity reacquisition",()=>{
 const fs=8192,bank=new PolyphaseChannelizer(fs,{numChannels:8,tapsPerPhase:20,maxFramesPerPush:128});
 const monitor=new PersistentChannelAnalyzer(fs,{numChannels:8,windowSize:256,analysisHop:64,fftSize:128,historyLength:16,lossAfter:2,reacquireAfter:2,classificationThreshold:.4,handoffAfter:2});
 const first=runMovingSignalBlocks({channelizer:bank,analyzer:monitor,sampleCount:8192,blockSizes:[113,257,31],signal:{startFrequencyHz:1124,sweepHzPerSecond:0,amplitude:.8,noiseRms:.001,seed:12}});
 const original=first.tracks.find(t=>t.channelIndex===1);assert.ok(original,"initial track should be acquired");
 const second=runMovingSignalBlocks({channelizer:bank,analyzer:monitor,startSample:8192,sampleCount:8192,blockSizes:[79,511,3],signal:{startFrequencyHz:1124,sweepHzPerSecond:0,amplitude:.8,noiseRms:.001,seed:12,fadeStartSample:8192,fadeEndSample:10000,minimumFade:.02,dropoutIntervals:[[10000,16384]]}});
 assert.ok(second.tracks.some(t=>t.id===original.id&&t.state==="lost"),"dropout should declare the original track lost");
 const third=runMovingSignalBlocks({channelizer:bank,analyzer:monitor,startSample:16384,sampleCount:8192,blockSizes:[1,97,1024],signal:{startFrequencyHz:1124,sweepHzPerSecond:0,amplitude:.8,noiseRms:.001,seed:12}});
 assert.ok(third.tracks.some(t=>t.id===original.id&&t.state!=="lost"),"signal return should reacquire the original stable identity");
});
test("two simultaneous emissions in adjacent PFB channels keep independent channel identities",()=>{
 const fs=8192,bank=new PolyphaseChannelizer(fs,{numChannels:8,tapsPerPhase:20,maxFramesPerPush:128});
 const monitor=new PersistentChannelAnalyzer(fs,{numChannels:8,windowSize:512,analysisHop:128,fftSize:128,historyLength:16,classificationThreshold:.4});
 const result=runMovingSignalBlocks({channelizer:bank,analyzer:monitor,sampleCount:16384,blockSizes:[257,1021,73],signal:{startFrequencyHz:1124,sweepHzPerSecond:0,amplitude:.75,noiseRms:.001,seed:31,interferer:{frequencyHz:2148,amplitude:.42,phase:.7}}});
 const active=result.tracks.filter(t=>t.state!=="lost");
 assert.ok(active.some(t=>t.channelIndex===1),"lower adjacent emission should be tracked in channel 1");
 assert.ok(active.some(t=>t.channelIndex===2),"upper adjacent emission should be tracked independently in channel 2; tracks="+JSON.stringify(active.map(x=>({id:x.id,ch:x.channelIndex,center:x.absoluteCenterOffsetHz,state:x.state}))));
 assert.notEqual(active.find(t=>t.channelIndex===1)?.id,active.find(t=>t.channelIndex===2)?.id);
});
test("combined sweep, fading, dropout, interferer and timing holdover remain observable in lab scenario",()=>{
 const fs=8192,bank=new PolyphaseChannelizer(fs,{numChannels:8,tapsPerPhase:20,maxFramesPerPush:64});
 const monitor=new PersistentChannelAnalyzer(fs,{numChannels:8,windowSize:512,analysisHop:64,fftSize:128,historyLength:16,lossAfter:3,reacquireAfter:2,handoffAfter:2,handoffMarginDb:1.5,classificationThreshold:.4,timingRecovery:false});
 monitor.configureTiming(1,128);
 const result=runMovingSignalBlocks({channelizer:bank,analyzer:monitor,sampleCount:32768,blockSizes:[1,19,257,1021,73,509],signal:{startFrequencyHz:1280,sweepHzPerSecond:180,amplitude:.85,noiseRms:.001,seed:77,fadeStartSample:9000,fadeEndSample:12000,minimumFade:.35,dropoutIntervals:[[22000,24500]],interferer:{frequencyHz:3072,amplitude:.16,phase:.4}}});
 const event=result.handoffs.find(x=>x.reason==="automatic"&&x.fromChannel===1&&x.toChannel===2);
 assert.ok(event,"combined impairment lab must observe the automatic adjacent-bin handoff");
 assert.ok(event.timingRetained&&Math.abs(event.phaseContinuityErrorRad)<1e-12);
 assert.equal(result.sampleCount,32768);
});