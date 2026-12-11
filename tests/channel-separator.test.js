import test from "node:test";
import assert from "node:assert/strict";
import { ComplexEmissionSeparator, measureChannelizerPrototypeResponse } from "../src/channel-separator.js";
import { designChannelizerPrototype } from "../src/channelizer.js";
function mix(fs,n,tones,noise=0){const i=new Float64Array(n),q=new Float64Array(n);for(let k=0;k<n;k++){for(const tone of tones){const p=2*Math.PI*tone.frequencyHz*k/fs+tone.phase;i[k]+=tone.amplitude*Math.cos(p);q[k]+=tone.amplitude*Math.sin(p);}if(noise){i[k]+=noise*Math.sin(k*12.9898);q[k]+=noise*Math.cos(k*7.123);}}return {i,q};}
function rms(i,q,start=0){let p=0;for(let n=start;n<i.length;n++)p+=i[n]*i[n]+q[n]*q[n];return Math.sqrt(p/Math.max(1,i.length-start));}
test("per-emission mixer and low-pass separates simultaneous tones in one PFB channel",()=>{
 const fs=1024,wantedInput=mix(fs,8192,[{frequencyHz:120,amplitude:1,phase:.2}],.002);
 const interferer=mix(fs,8192,[{frequencyHz:280,amplitude:.7,phase:1.1}],.002);
 const wantedBranch=new ComplexEmissionSeparator(fs,{centerOffsetHz:120,bandwidthHz:32,taps:65});
 const interfererBranch=new ComplexEmissionSeparator(fs,{centerOffsetHz:120,bandwidthHz:32,taps:65});
 const wantedOut=wantedBranch.process(wantedInput.i,wantedInput.q),leakageOut=interfererBranch.process(interferer.i,interferer.q);
 const wanted=rms(wantedOut.i,wantedOut.q,256),leakage=rms(leakageOut.i,leakageOut.q,256);
 const isolationDb=20*Math.log10(wanted/Math.max(leakage,1e-15));
 assert.ok(isolationDb>18,"measured same-channel rejection "+isolationDb.toFixed(1)+" dB (wanted="+wanted+", leakage="+leakage+")");
});
test("per-emission separator preserves phase and FIR history across arbitrary block boundaries",()=>{
 const fs=2048,signal=mix(fs,4097,[{frequencyHz:-173,amplitude:.8,phase:.7},{frequencyHz:331,amplitude:.3,phase:1.2}],.001);
 const a=new ComplexEmissionSeparator(fs,{centerOffsetHz:-173,bandwidthHz:90}),b=new ComplexEmissionSeparator(fs,{centerOffsetHz:-173,bandwidthHz:90});
 const whole=a.process(signal.i,signal.q);let pos=0,ii=[],qq=[];
 for(const size of [1,17,255,3,1024,71,2048]){if(pos>=signal.i.length)break;const end=Math.min(signal.i.length,pos+size),r=b.process(signal.i.subarray(pos,end),signal.q.subarray(pos,end));ii.push(...r.i);qq.push(...r.q);pos=end;}
 if(pos<signal.i.length){const r=b.process(signal.i.subarray(pos),signal.q.subarray(pos));ii.push(...r.i);qq.push(...r.q);}
 assert.equal(ii.length,whole.i.length);for(let n=0;n<ii.length;n++){assert.ok(Math.abs(ii[n]-whole.i[n])<1e-12);assert.ok(Math.abs(qq[n]-whole.q[n])<1e-12);}
 assert.equal(b.totalSamples,signal.i.length);assert.equal(b.phase,a.phase);
});
test("PFB prototype response calibration reports passband gain, phase and group delay",()=>{
 const taps=designChannelizerPrototype(8,{tapsPerPhase:20}),center=measureChannelizerPrototypeResponse(taps,0,8192),edge=measureChannelizerPrototypeResponse(taps,480,8192),stop=measureChannelizerPrototypeResponse(taps,900,8192);
 assert.ok(center.gain>.99&&center.gain<1.01);assert.equal(center.groupDelaySamples,(taps.length-1)/2);
 assert.ok(edge.gain>stop.gain);assert.ok(Number.isFinite(edge.phaseRad));assert.ok(Number.isFinite(stop.gainDb));
});

test("per-emission separator reset clears NCO phase and FIR history",()=>{
 const fs=1024,signal=mix(fs,256,[{frequencyHz:90,amplitude:.8,phase:.3}]);
 const branch=new ComplexEmissionSeparator(fs,{centerOffsetHz:90,bandwidthHz:40});
 branch.process(signal.i,signal.q);assert.ok(branch.totalSamples>0);assert.notEqual(branch.phase,0);
 branch.reset();assert.equal(branch.totalSamples,0);assert.equal(branch.phase,0);assert.equal(branch.head,0);
 assert.ok(branch.historyI.every(v=>v===0)&&branch.historyQ.every(v=>v===0));
 const fresh=new ComplexEmissionSeparator(fs,{centerOffsetHz:90,bandwidthHz:40});
 const a=branch.process(signal.i,signal.q),b=fresh.process(signal.i,signal.q);
 for(let n=0;n<a.i.length;n++){assert.ok(Math.abs(a.i[n]-b.i[n])<1e-12);assert.ok(Math.abs(a.q[n]-b.q[n])<1e-12);}
});
