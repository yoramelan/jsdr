import test from "node:test";
import assert from "node:assert/strict";
import { createSignal } from "../src/signal-model.js";
import { PolyphaseChannelizer, selectChannelCandidates, FrequencyCorrector, designChannelizerPrototype,
 designRootRaisedCosine, ComplexMatchedFilter, GardnerTimingRecovery, analyzeChannelizedCapture } from "../src/channelizer.js";
import { createDefaultDecoderRegistry } from "../src/builtin-decoders.js";

function rng(seed=0x9e3779b9){let x=seed>>>0;return()=>{x^=x<<13;x^=x>>>17;x^=x<<5;return(x>>>0)/0x100000000;};}
function iq(n,fs,tones=[],noise=0,seed=1){
 const random=rng(seed),i=new Float64Array(n),q=new Float64Array(n);
 for(let t=0;t<tones.length;t++){}
 for(let k=0;k<n;k++){let re=0,im=0;for(const tone of tones){const p=2*Math.PI*tone.frequency*k/fs+ (tone.phase??0);re+=(tone.amplitude??1)*Math.cos(p);im+=(tone.amplitude??1)*Math.sin(p);}i[k]=re+(random()-.5)*noise;q[k]=im+(random()-.5)*noise;}
 return createSignal({i,q,sampleRate:fs,centerFrequencyHz:145000000,source:"deterministic-channelizer-vector"});
}
function concat(parts){const n=parts.reduce((s,x)=>s+x.length,0),out=new Float64Array(n);let at=0;for(const p of parts){out.set(p,at);at+=p.length;}return out;}
function channelEnergy(channel,skip=32){let s=0,n=0;for(let k=skip;k<channel.i.length;k++){s+=channel.i[k]**2+channel.q[k]**2;n++;}return s/Math.max(1,n);}
function run(bank,i,q,blocks){
 const output=new Map(bank.channelIndices.map(k=>[k,{i:[],q:[]} ]));let at=0;
 for(const size of blocks){if(at>=i.length)break;const end=Math.min(i.length,at+size);let pos=at;
  while(pos<end){const r=bank.push(i.subarray(pos,end),q.subarray(pos,end));pos+=r.acceptedSamples;
   for(const c of r.channels){const o=output.get(c.channelIndex);o.i.push(...c.i);o.q.push(...c.q);}
   if(!r.acceptedSamples&&r.backpressure)throw new Error("no progress");
  }at=end;
 }
 if(at<i.length){let pos=at;while(pos<i.length){const r=bank.push(i.subarray(pos),q.subarray(pos));pos+=r.acceptedSamples;for(const c of r.channels){const o=output.get(c.channelIndex);o.i.push(...c.i);o.q.push(...c.q);}if(!r.acceptedSamples)throw new Error("no progress");}}
 return new Map([...output].map(([k,v])=>[k,{i:Float64Array.from(v.i),q:Float64Array.from(v.q)}]));
}

test("PFB prototype is finite, normalized and split into equal polyphase branches",()=>{
 const h=designChannelizerPrototype(8,{tapsPerPhase:12});
 assert.equal(h.length,96);assert.ok(h.every(Number.isFinite));assert.ok(Math.abs(h.reduce((a,b)=>a+b,0)-1)<1e-10);
});

test("PFB separates simultaneous adjacent channels and suppresses cross-channel leakage",()=>{
 const fs=8192,n=32768,s=iq(n,fs,[{frequency:1024+128,amplitude:.7},{frequency:2048+160,amplitude:.22}],.006,99);
 const bank=new PolyphaseChannelizer(fs,{numChannels:8,tapsPerPhase:16,maxFramesPerPush:128});
 const out=run(bank,s.i,s.q,[n]);
 const e1=channelEnergy(out.get(1)),e2=channelEnergy(out.get(2));
 assert.ok(e1>e2*4,`ch1=${e1} ch2=${e2}`);
 assert.ok(e2>channelEnergy(out.get(1))*0.02);
 const other=Math.max(...[0,3,4,5,6,7].map(k=>channelEnergy(out.get(k))));
 assert.ok(e1>other*30,`wanted=${e1} other=${other}`);
});

test("PFB output is bitwise-equivalent within floating tolerance across arbitrary split blocks",()=>{
 const s=iq(12037,96000,[{frequency:12000+340,amplitude:.5},{frequency:-24000+210,amplitude:.18}],.002,0x1234);
 const a=new PolyphaseChannelizer(s.sampleRate,{numChannels:8,tapsPerPhase:10,maxFramesPerPush:1000});
 const b=new PolyphaseChannelizer(s.sampleRate,{numChannels:8,tapsPerPhase:10,maxFramesPerPush:1000});
 const whole=run(a,s.i,s.q,[s.i.length]),split=run(b,s.i,s.q,[1,7,23,2,511,3,1024,5,2048,17,4096]);
 for(const k of a.channelIndices){const x=whole.get(k),y=split.get(k);assert.equal(x.i.length,y.i.length);for(let n=0;n<x.i.length;n++){assert.ok(Math.abs(x.i[n]-y.i[n])<1e-11);assert.ok(Math.abs(x.q[n]-y.q[n])<1e-11);}}
});

test("PFB applies explicit backpressure without losing unaccepted suffix and resets overlap",()=>{
 const fs=48000,s=iq(1024,fs,[{frequency:6000+100,amplitude:.5}]);
 const bank=new PolyphaseChannelizer(fs,{numChannels:8,tapsPerPhase:8,maxFramesPerPush:2});
 const first=bank.push(s.i,s.q);
 assert.equal(first.framesEmitted,2);assert.equal(first.acceptedSamples,16);assert.equal(first.backpressure,true);
 const rest=bank.push(s.i.subarray(first.acceptedSamples),s.q.subarray(first.acceptedSamples));
 assert.equal(rest.framesEmitted,2);assert.equal(rest.acceptedSamples,16);
 assert.equal(bank.totalAcceptedSamples,32);
 bank.reset();assert.equal(bank.totalAcceptedSamples,0);assert.equal(bank.framesEmitted,0);assert.equal(bank.bufferedSamples,0);
 const fresh=bank.push(s.i.subarray(0,8),s.q.subarray(0,8));assert.equal(fresh.framesEmitted,1);
});

test("automatic channel selection maps emissions to nearest bin and residual offset",()=>{
 const detection={signals:[{centerOffsetHz:1180,bandwidthHz:180,snrDb:20,confidence:.8},{centerOffsetHz:-1800,bandwidthHz:100,snrDb:12,confidence:.7}]};
 const selected=selectChannelCandidates(detection,{sampleRate:8192,numChannels:8});
 assert.equal(selected.length,2);assert.equal(selected[0].channelIndex,1);assert.equal(selected[0].centerOffsetHz,1024);assert.equal(selected[0].residualFrequencyHz,156);
 assert.equal(selected[1].channelIndex,6);assert.equal(selected[1].centerOffsetHz,-2048);assert.equal(selected[1].residualFrequencyHz,248);
});

test("frequency corrector tracks phase continuously over split blocks",()=>{
 const fs=12000,frequency=735,n=2000,s=iq(n,fs,[{frequency,amplitude:1}]);
 const corrector=new FrequencyCorrector(fs,frequency);
 const a=corrector.process(s.i.subarray(0,713),s.q.subarray(0,713)),b=corrector.process(s.i.subarray(713),s.q.subarray(713));
 const re=concat([a.i,b.i]),im=concat([a.q,b.q]);
 let meanI=0,meanQ=0;for(let k=0;k<n;k++){meanI+=re[k];meanQ+=im[k];}
 assert.ok(Math.abs(meanI/n-1)<1e-10);assert.ok(Math.abs(meanQ/n)<1e-10);
});

test("root-raised-cosine matched filter has finite unit-energy taps and block continuity",()=>{
 const taps=designRootRaisedCosine(4,{spanSymbols:8,rolloff:.25});
 assert.ok(taps.length>20);assert.ok(taps.every(Number.isFinite));assert.ok(Math.abs(taps.reduce((s,x)=>s+x*x,0)-1)<1e-10);
 const input=iq(1000,48000,[{frequency:3000,amplitude:.4}]),one=new ComplexMatchedFilter(taps),two=new ComplexMatchedFilter(taps);
 const a=one.process(input.i,input.q),b1=two.process(input.i.subarray(0,333),input.q.subarray(0,333)),b2=two.process(input.i.subarray(333),input.q.subarray(333));
 const bi=concat([b1.i,b2.i]),bq=concat([b1.q,b2.q]);for(let k=0;k<a.i.length;k++){assert.ok(Math.abs(a.i[k]-bi[k])<1e-11);assert.ok(Math.abs(a.q[k]-bq[k])<1e-11);}
});

test("Gardner timing recovery emits symbols with bounded memory across arbitrary blocks",()=>{
 const sps=4,n=4096,s=iq(n,48000,Array.from({length:64},(_,k)=>({frequency:1200+k*1,amplitude:.003})));
 const loop=new GardnerTimingRecovery(sps,{maxBufferedSamples:512});
 let accepted=0,symbols=0,offset=0;
 while(offset<s.i.length){const end=Math.min(offset+173,s.i.length),r=loop.push(s.i.subarray(offset,end),s.q.subarray(offset,end));offset+=r.acceptedSamples;accepted+=r.acceptedSamples;symbols+=r.i.length;if(!r.acceptedSamples)throw new Error("timing loop backpressure made no progress");}
 assert.equal(accepted,n);assert.ok(symbols>900&&symbols<1200);assert.ok(loop.count<512);
 loop.reset();assert.equal(loop.count,0);assert.equal(loop.totalAcceptedSamples,0);
});

test("channelized capture independently analyzes selected channels and decoder availability",()=>{
 const fs=8192,n=32768,s=iq(n,fs,[{frequency:1024+120,amplitude:.7},{frequency:2048+140,amplitude:.2}],.002,123);
 const result=analyzeChannelizedCapture(s,{numChannels:8,tapsPerPhase:16,fftSize:256,thresholdDb:8,minSnrDb:6});
 assert.equal(result.state,"analyzed");assert.ok(result.channels.length>=2);
 assert.ok(result.channels.every(c=>c.sampleCount===4096));
 assert.ok(result.channels.some(c=>c.channelIndex===1));assert.ok(result.channels.some(c=>c.channelIndex===2));
 assert.ok(result.channels.every(c=>c.decoder.state==="candidate"||c.decoder.state==="unsupported"));
 assert.ok(result.channels.every(c=>c.analysis.sampleCount===c.sampleCount));
});

test("weak in-band signal remains present under deterministic noise and overlapping-channel captures remain separate",()=>{
 const fs=16384,n=32768,s=iq(n,fs,[{frequency:2048+80,amplitude:.08},{frequency:-4096+110,amplitude:.5}],.01,0xabcdef);
 const bank=new PolyphaseChannelizer(fs,{numChannels:8,tapsPerPhase:16,maxFramesPerPush:128});
 const out=run(bank,s.i,s.q,[31,127,509,2048,4096,8192]);
 assert.ok(channelEnergy(out.get(1))>0.0005);
 assert.ok(channelEnergy(out.get(6))>0.05);
});

test("Gardner loop reports bounded-buffer overflow and accepts the retried suffix",()=>{
 const loop=new GardnerTimingRecovery(8,{maxBufferedSamples:64});
 const i=new Float64Array(256).fill(.5),q=new Float64Array(256);
 let offset=0,produced=0,observedBackpressure=false;
 while(offset<i.length){
  const r=loop.push(i.subarray(offset),q.subarray(offset));
  offset+=r.acceptedSamples;produced+=r.i.length;observedBackpressure ||= r.backpressure;
  if(!r.acceptedSamples)throw new Error("Gardner loop stalled");
 }
 assert.equal(offset,i.length);assert.equal(loop.totalAcceptedSamples,i.length);
 assert.ok(observedBackpressure);assert.ok(produced>0);assert.ok(loop.count<64);
});
test("two emissions in one PFB bin remain one shared channel candidate, not falsely split",()=>{
 const detection={signals:[{centerOffsetHz:1100,snrDb:18},{centerOffsetHz:1190,snrDb:12}]};
 const selected=selectChannelCandidates(detection,{sampleRate:8192,numChannels:8});
 assert.equal(selected.length,1);assert.equal(selected[0].channelIndex,1);assert.equal(selected[0].snrDb,18);
});

test("Kaiser prototype has bounded stop-band response and normalized edge design",()=>{
 const taps=designChannelizerPrototype(8,{tapsPerPhase:20,cutoffFraction:.49,window:"kaiser",kaiserBeta:8.6});
 assert.equal(taps.length,160);assert.ok(Math.abs(taps.reduce((s,x)=>s+x,0)-1)<1e-10);
 const frequency=.09,real=taps.reduce((s,x,n)=>s+x*Math.cos(2*Math.PI*frequency*n),0),imag=taps.reduce((s,x,n)=>s-x*Math.sin(2*Math.PI*frequency*n),0);
 assert.ok(Math.hypot(real,imag)<.001,"Kaiser stop-band magnitude "+Math.hypot(real,imag));
});