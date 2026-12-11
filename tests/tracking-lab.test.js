import test from "node:test";
import assert from "node:assert/strict";
import { PolyphaseChannelizer } from "../src/channelizer.js";
import { PersistentChannelAnalyzer } from "../src/channel-tracker.js";
import { generateMovingSignalBlock, runMovingSignalBlocks } from "../src/tracking-lab.js";

test("moving sweep crosses a real PFB boundary and triggers automatic stable-ID handoff",()=>{
 const fs=8192,bank=new PolyphaseChannelizer(fs,{numChannels:8,tapsPerPhase:20,maxFramesPerPush:64});
 const monitor=new PersistentChannelAnalyzer(fs,{numChannels:8,windowSize:512,analysisHop:64,fftSize:128,historyLength:16,
  lossAfter:3,reacquireAfter:2,handoffAfter:2,handoffMarginDb:1.5,classificationThreshold:.4});
 const result=runMovingSignalBlocks({channelizer:bank,analyzer:monitor,sampleCount:32768,blockSizes:[1,19,257,1021,73,509],
  signal:{startFrequencyHz:1280,sweepHzPerSecond:180,amplitude:.85,noiseRms:.001,seed:77}});
 assert.equal(result.sampleCount,32768);
 assert.ok(result.handoffs.some(e=>e.reason==="automatic"&&e.fromChannel===1&&e.toChannel===2),
  `the live PFB/UASE path must hand channel 1 to 2; events=${JSON.stringify(result.handoffs)} tracks=${JSON.stringify(result.tracks.map(x=>({id:x.id,ch:x.channelIndex,state:x.state,center:x.absoluteCenterOffsetHz,snr:x.snrDb,miss:x.missCount})))} detections=${JSON.stringify(result.updates.filter(x=>x.confidence>.1).map(x=>({ch:x.channelIndex,state:x.state,center:x.absoluteCenterOffsetHz,snr:x.snrDb,confidence:x.confidence})))}`);
 const automatic=result.handoffs.filter(e=>e.reason==="automatic");
 assert.ok(automatic.every(e=>e.trackId&&Number.isFinite(e.absoluteCenterOffsetHz)));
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
