import test from "node:test";
import assert from "node:assert/strict";
import { createSignal } from "../src/signal-model.js";
import { PolyphaseChannelizer, FrequencyCorrector, GardnerTimingRecovery, designRootRaisedCosine } from "../src/channelizer.js";
import { BoundedIqWindow, PersistentChannelAnalyzer, detectIndependentEmissionPeaks } from "../src/channel-tracker.js";

function rng(seed=0x12345678){let x=seed>>>0;return()=>{x^=x<<13;x^=x>>>17;x^=x<<5;return(x>>>0)/0x100000000;};}
function tone(n,fs,frequency,amplitude=.7,noise=.002,seed=1){const random=rng(seed),i=new Float64Array(n),q=new Float64Array(n);for(let k=0;k<n;k++){const p=2*Math.PI*frequency*k/fs;i[k]=amplitude*Math.cos(p)+(random()-.5)*noise;q[k]=amplitude*Math.sin(p)+(random()-.5)*noise;}return createSignal({i,q,sampleRate:fs,source:"persistent-channel-test"});}
function feed(bank,monitor,i,q,blocks){let pos=0;for(const size of blocks){if(pos>=i.length)break;const end=Math.min(i.length,pos+size);while(pos<end){const r=bank.push(i.subarray(pos,end),q.subarray(pos,end));pos+=r.acceptedSamples;monitor.push(r.channels,{inputSamples:r.acceptedSamples});if(!r.acceptedSamples)throw Error("PFB stalled");}}while(pos<i.length){const r=bank.push(i.subarray(pos),q.subarray(pos));pos+=r.acceptedSamples;monitor.push(r.channels,{inputSamples:r.acceptedSamples});if(!r.acceptedSamples)throw Error("PFB stalled");}}
function pulseVector(modulation,{symbols=320,sps=4.1,offset=.37,carrierHz=73,sampleRate=4096,noise=.008,seed=8}={}){
 const random=rng(seed),taps=designRootRaisedCosine(4,{spanSymbols:8,rolloff:.35}),count=Math.ceil(symbols*sps)+taps.length+32;
 const upI=new Float64Array(count),upQ=new Float64Array(count);
 for(let k=0;k<symbols;k++){let a,b;if(modulation==="BPSK"){a=random()<.5?-1:1;b=0;}else{a=(random()<.5?-1:1)/Math.SQRT2;b=(random()<.5?-1:1)/Math.SQRT2;}const at=Math.round(k*sps);upI[at]=a;upQ[at]=b;}
 const txI=new Float64Array(count+taps.length),txQ=new Float64Array(count+taps.length);
 for(let n=0;n<txI.length;n++){let ri=0,rq=0;for(let k=0;k<taps.length;k++){const at=n-k;if(at>=0&&at<count){ri+=upI[at]*taps[k];rq+=upQ[at]*taps[k];}}txI[n]=ri;txQ[n]=rq;}
 const length=Math.floor((symbols-8)*sps),i=new Float64Array(length),q=new Float64Array(length);
 for(let n=0;n<length;n++){const t=n+offset,at=Math.floor(t),mu=t-at;const re=(txI[at]??0)*(1-mu)+(txI[at+1]??0)*mu,im=(txQ[at]??0)*(1-mu)+(txQ[at+1]??0)*mu,p=2*Math.PI*carrierHz*n/sampleRate;i[n]=re*Math.cos(p)-im*Math.sin(p)+(random()-.5)*noise;q[n]=re*Math.sin(p)+im*Math.cos(p)+(random()-.5)*noise;}
 return {i,q,sampleRate,sps};
}
function cpfskVector({symbols=300,sps=4.1,carrierHz=47,sampleRate=4096,noise=.006,seed=9}={}){
 const random=rng(seed),length=Math.floor(symbols*sps),i=new Float64Array(length),q=new Float64Array(length);let phase=0;
 for(let n=0;n<length;n++){const bit=Math.floor(n/sps)%2===0?1:-1;phase+=2*Math.PI*(carrierHz+bit*sampleRate/(sps*7))/sampleRate;i[n]=Math.cos(phase)+(random()-.5)*noise;q[n]=Math.sin(phase)+(random()-.5)*noise;}
 return {i,q,sampleRate,sps};
}

test("bounded per-channel IQ windows retain only newest samples in chronological order",()=>{
 const w=new BoundedIqWindow(64),i=Float64Array.from({length:100},(_,k)=>k),q=Float64Array.from(i, x=>-x);
 w.push(i,q);const s=w.snapshot();assert.equal(s.i.length,64);assert.equal(s.i[0],36);assert.equal(s.i[63],99);assert.equal(s.q[0],-36);assert.equal(w.totalWritten,100);
 w.reset();assert.equal(w.count,0);assert.equal(w.totalWritten,0);
});

test("persistent rolling UASE creates independent channel state and bounded confidence histories",()=>{
 const fs=8192,s=tone(16384,fs,1024+120,.7,.004),bank=new PolyphaseChannelizer(fs,{numChannels:8,tapsPerPhase:16,maxFramesPerPush:128});
 const monitor=new PersistentChannelAnalyzer(fs,{numChannels:8,windowSize:512,analysisHop:128,fftSize:128,historyLength:5,classificationThreshold:.5});
 feed(bank,monitor,s.i,s.q,[16384]);
 const channels=monitor.snapshot();assert.equal(channels.length,8);assert.ok(channels.every(c=>c.bufferedSamples<=512&&c.bufferCapacity===512));
 assert.ok(monitor.analysisCount>0);assert.ok(channels.some(c=>c.channelIndex===1&&c.confidenceHistory.length>0));
 assert.ok(monitor.totalChannelSamples<=8*512*100);
});

test("rolling channel analysis is equivalent across arbitrary input block boundaries",()=>{
 const fs=8192,s=tone(12289,fs,1024+100,.6,.003,33);
 const make=()=>({bank:new PolyphaseChannelizer(fs,{numChannels:8,tapsPerPhase:12,maxFramesPerPush:128}),monitor:new PersistentChannelAnalyzer(fs,{numChannels:8,windowSize:512,analysisHop:128,fftSize:128,historyLength:8,classificationThreshold:.5})});
 const a=make(),b=make();feed(a.bank,a.monitor,s.i,s.q,[s.i.length]);feed(b.bank,b.monitor,s.i,s.q,[1,7,17,255,3,1024,19,2049,4096]);
 const x=a.monitor.snapshot(),y=b.monitor.snapshot();assert.equal(a.monitor.analysisCount,b.monitor.analysisCount);
 for(let k=0;k<8;k++){assert.equal(x[k].bufferedSamples,y[k].bufferedSamples);const wx=a.monitor.channels.get(k).window.snapshot(),wy=b.monitor.channels.get(k).window.snapshot();assert.equal(wx.i.length,wy.i.length);for(let n=0;n<wx.i.length;n++){assert.ok(Math.abs(wx.i[n]-wy.i[n])<1e-10);assert.ok(Math.abs(wx.q[n]-wy.q[n])<1e-10);}assert.equal(x[k].confidenceHistory.length,y[k].confidenceHistory.length);for(let n=0;n<x[k].confidenceHistory.length;n++)assert.ok(Math.abs(x[k].confidenceHistory[n]-y[k].confidenceHistory[n])<.01);assert.equal(x[k].state,y[k].state);}
});

test("channel tracks transition through acquisition, loss and reacquisition without losing identity",()=>{
 const fs=8192,bank=new PolyphaseChannelizer(fs,{numChannels:8,tapsPerPhase:16,maxFramesPerPush:128});
 const monitor=new PersistentChannelAnalyzer(fs,{numChannels:8,windowSize:256,analysisHop:128,fftSize:128,lossAfter:2,reacquireAfter:2,classificationThreshold:.4});
 const active=tone(4096,fs,1024+100,.8,.001,4),silence=tone(4096,fs,0,0,.001,5);
 feed(bank,monitor,active.i,active.q,[4096]);
 const before=monitor.trackSnapshot().find(t=>t.channelIndex===1);assert.ok(before,"initial signal track missing");
 feed(bank,monitor,silence.i,silence.q,[4096]);
 const lost=monitor.trackSnapshot().find(t=>t.id===before.id);assert.ok(lost);assert.equal(lost.state,"lost");
 feed(bank,monitor,active.i,active.q,[4096]);
 const after=monitor.trackSnapshot().find(t=>t.id===before.id);assert.ok(after);assert.notEqual(after.state,"lost");
});

test("NCO offset changes preserve phase across blocks and reset clears phase",()=>{
 const fs=12000,c=new FrequencyCorrector(fs,120);c.process(new Float64Array(137),new Float64Array(137));const phase=c.phase;
 c.setOffset(245);assert.equal(c.phase,phase);c.process(new Float64Array(41),new Float64Array(41));assert.notEqual(c.phase,phase);
 c.reset();assert.equal(c.phase,0);
});

test("pulse-shaped BPSK and QPSK timing loops retain clock state across arbitrary splits under carrier offset and noise",()=>{
 for(const modulation of ["BPSK","QPSK"]){
  const v=pulseVector(modulation),a=new GardnerTimingRecovery(4,{maxBufferedSamples:8192,proportionalGain:.002,integralGain:.00002}),b=new GardnerTimingRecovery(4,{maxBufferedSamples:8192,proportionalGain:.002,integralGain:.00002});
  const one=a.push(v.i,v.q);let pos=0,symbols=0,last=[];while(pos<v.i.length){const end=Math.min(pos+137,v.i.length),r=b.push(v.i.subarray(pos,end),v.q.subarray(pos,end));pos+=r.acceptedSamples;symbols+=r.i.length;last.push(...r.timingErrors);if(!r.acceptedSamples)throw Error("timing loop stalled");}
  assert.ok(one.i.length>v.i.length/5);assert.ok(Math.abs(one.estimatedSamplesPerSymbol-4)<.5);
  assert.ok(Math.abs(symbols-one.i.length)<=1);assert.ok(last.every(Number.isFinite));assert.ok(b.count<8192);
 }
});

test("CPFSK vectors with symbol-clock offset, carrier offset and noise remain finite through timing recovery",()=>{
 const v=cpfskVector(),loop=new GardnerTimingRecovery(4,{maxBufferedSamples:2048,proportionalGain:.001,integralGain:.00001});
 let pos=0,count=0;while(pos<v.i.length){const end=Math.min(pos+89,v.i.length),r=loop.push(v.i.subarray(pos,end),v.q.subarray(pos,end));pos+=r.acceptedSamples;count+=r.i.length;if(!r.acceptedSamples)throw Error("FSK timing loop stalled");}
 assert.ok(count>v.i.length/8);assert.ok(Number.isFinite(loop.omega));assert.ok(loop.omega>3.5&&loop.omega<4.5);assert.ok(loop.count<2048);
});

test("persistent monitor reset clears all windows, tracks, NCO phase and synchronization state",()=>{
 const fs=8192,s=tone(8192,fs,1024+100),bank=new PolyphaseChannelizer(fs,{numChannels:8,tapsPerPhase:12,maxFramesPerPush:128});
 const monitor=new PersistentChannelAnalyzer(fs,{numChannels:8,windowSize:256,analysisHop:128,fftSize:128,classificationThreshold:.4});
 feed(bank,monitor,s.i,s.q,[8192]);monitor.reset();bank.reset();
 assert.equal(monitor.trackSnapshot().length,0);assert.equal(monitor.analysisCount,0);assert.ok(monitor.snapshot().every(c=>c.bufferedSamples===0&&c.state==="searching"&&c.carrierPhase===0));
});

test("adjacent-bin handoff preserves stable identity, NCO phase and correction",()=>{
 const fs=8192,s=tone(8192,fs,1024+100,.8,.001,21),bank=new PolyphaseChannelizer(fs,{numChannels:8,tapsPerPhase:12,maxFramesPerPush:128});
 const monitor=new PersistentChannelAnalyzer(fs,{numChannels:8,windowSize:256,analysisHop:128,fftSize:128,classificationThreshold:.4});
 feed(bank,monitor,s.i,s.q,[8192]);const track=monitor.trackSnapshot().find(t=>t.channelIndex===1);assert.ok(track);
 const source=monitor.channels.get(1),target=monitor.channels.get(2);if(target.trackId){monitor.tracks.get(target.trackId).state="lost";target.trackId=null;}monitor.configureTiming(1,180);const timingLoop=source.timingLoop;source.corrector.phase=1.234;source.corrector.setOffset(37);
 const result=monitor.handoffTrack(track.id,2,{absoluteCenterOffsetHz:1100});
 assert.equal(result.trackId,track.id);assert.equal(result.fromChannel,1);assert.equal(result.toChannel,2);
 assert.equal(target.corrector.phase,1.234);assert.equal(target.corrector.offsetHz,37);assert.equal(target.timingLoop,timingLoop);
 assert.equal(monitor.trackSnapshot().find(t=>t.id===track.id).channelIndex,2);assert.equal(source.state,"handoff");
});

test("per-channel matched filtering and Gardner state can be configured and retained",()=>{
 const fs=8192,monitor=new PersistentChannelAnalyzer(fs,{numChannels:8,windowSize:512,analysisHop:128,fftSize:128,timingRecovery:false});
 const configured=monitor.configureTiming(3,180,{proportionalGain:.002,integralGain:.00002});
 assert.equal(configured.channelIndex,3);assert.ok(configured.samplesPerSymbol>2);
 const ch=monitor.channels.get(3),loop=ch.timingLoop;
 const i=new Float64Array(256),q=new Float64Array(256);for(let n=0;n<i.length;n++)i[n]=Math.sin(2*Math.PI*n/8);
 monitor.push([{channelIndex:3,sampleRate:1024,i:i.subarray(0,100),q:q.subarray(0,100)}]);
 monitor.push([{channelIndex:3,sampleRate:1024,i:i.subarray(100),q:q.subarray(100)}]);
 assert.equal(ch.timingLoop,loop);assert.equal(monitor.snapshot().find(x=>x.channelIndex===3).timing.enabled,true);
});

test("two simultaneous emissions inside one PFB channel receive independent tracks and UASE",()=>{
 const fs=8192,n=16384,i=new Float64Array(n),q=new Float64Array(n);
 for(let k=0;k<n;k++){for(const tone of [{f:1080,a:.8,p:.2},{f:1240,a:.48,p:1.1}]){const p=2*Math.PI*tone.f*k/fs+tone.p;i[k]+=tone.a*Math.cos(p);q[k]+=tone.a*Math.sin(p);}i[k]+=(rng(100+k)()-.5)*.001;q[k]+=(rng(200+k)()-.5)*.001;}
 const bank=new PolyphaseChannelizer(fs,{numChannels:8,tapsPerPhase:20,maxFramesPerPush:128});
 const monitor=new PersistentChannelAnalyzer(fs,{numChannels:8,windowSize:512,analysisHop:128,fftSize:256,historyLength:8,classificationThreshold:.35,maxEmissionsPerChannel:8});
 feed(bank,monitor,i,q,[1,31,257,1024,7,4096,113,8192]);
 const same=monitor.trackSnapshot().filter(t=>t.channelIndex===1&&t.state!=="lost");
 assert.ok(same.length>=2,"expected two independently tracked emissions in channel 1: "+JSON.stringify(same.map(t=>({id:t.id,center:t.absoluteCenterOffsetHz,snr:t.snrDb,state:t.state}))));
 assert.ok(same.every(t=>t.separation.state==="separated"&&t.separation.samples>0));
 assert.ok(same.every(t=>t.modulation&&t.decoder),"each separated track should receive its own UASE result");
 assert.ok(Math.abs(same[0].absoluteCenterOffsetHz-same[1].absoluteCenterOffsetHz)>100);
});

test("independent spectral peak detector resolves two in-band complex carriers",()=>{
 const fs=1024,n=512,i=new Float64Array(n),q=new Float64Array(n);
 for(let k=0;k<n;k++){for(const tone of [{f:56,a:1,p:.2},{f:216,a:.6,p:1.1}]){const p=2*Math.PI*tone.f*k/fs+tone.p;i[k]+=tone.a*Math.cos(p);q[k]+=tone.a*Math.sin(p);}}
 const peaks=detectIndependentEmissionPeaks(i,q,fs,{fftSize:256,minPeakSnrDb:10});
 assert.ok(peaks.length>=2,"peaks="+JSON.stringify(peaks));
 assert.ok(Math.abs(peaks[0].centerOffsetHz-56)<5);assert.ok(Math.abs(peaks[1].centerOffsetHz-216)<5);
});

test("crossing same-channel chirps retain two identities through a weak-signal fade and deterministic noise",()=>{
 const fs=8192,n=32768,i=new Float64Array(n),q=new Float64Array(n),random=rng(0x5a17);
 let p1=0,p2=.8;
 for(let k=0;k<n;k++){
  const t=k/(n-1),f1=1060+160*t,f2=1220-160*t;
  const fade=k<13000||k>19000?1:k<15000?1-.7*(k-13000)/2000:.3+.7*(k-15000)/4000;
  p1+=2*Math.PI*f1/fs;p2+=2*Math.PI*f2/fs;
  i[k]=.8*Math.cos(p1)+.3*fade*Math.cos(p2)+(random()-.5)*.006;
  q[k]=.8*Math.sin(p1)+.3*fade*Math.sin(p2)+(random()-.5)*.006;
 }
 const bank=new PolyphaseChannelizer(fs,{numChannels:8,tapsPerPhase:20,maxFramesPerPush:64});
 const monitor=new PersistentChannelAnalyzer(fs,{numChannels:8,windowSize:512,analysisHop:128,fftSize:256,historyLength:16,lossAfter:8,reacquireAfter:2,classificationThreshold:.35,maxEmissionsPerChannel:8});
 let offset=0,chunk=0,firstIds=null;const sizes=[13,251,1024,57,509,31];
 while(offset<n){
  const end=Math.min(n,offset+sizes[chunk++%sizes.length]);let pos=offset;
  while(pos<end){const r=bank.push(i.subarray(pos,end),q.subarray(pos,end));pos+=r.acceptedSamples;monitor.push(r.channels,{inputSamples:r.acceptedSamples});if(!r.acceptedSamples)throw Error("crossing-signal PFB stalled");}
  offset=end;
  if(!firstIds&&offset>=4096){
   const initial=monitor.trackSnapshot().filter(t=>t.channelIndex===1&&t.state!=="lost").sort((a,b)=>a.absoluteCenterOffsetHz-b.absoluteCenterOffsetHz);
   if(initial.length>=2)firstIds=initial.slice(0,2).map(t=>t.id);
  }
 }
 const tracks=monitor.trackSnapshot().filter(t=>t.channelIndex===1&&t.state!=="lost");
 assert.ok(firstIds,"two independent carriers must be acquired before their crossing: "+JSON.stringify(tracks.map(t=>({id:t.id,center:t.absoluteCenterOffsetHz,state:t.state}))));
 const lowId=tracks.find(t=>t.id===firstIds[0]),highId=tracks.find(t=>t.id===firstIds[1]);
 assert.ok(lowId&&highId,"both original signal identities must remain available after crossing");
 assert.ok(lowId.absoluteCenterOffsetHz>highId.absoluteCenterOffsetHz,"the initially lower and higher trajectories should exchange frequency order; firstIds="+JSON.stringify(firstIds)+" final="+JSON.stringify(tracks.map(t=>({id:t.id,center:t.absoluteCenterOffsetHz,rate:t.frequencyRateHzPerSample,state:t.state,miss:t.missCount}))) );
 assert.ok(tracks.every(t=>t.separation.state==="separated"&&t.separation.samples>0));
});