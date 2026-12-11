import test from "node:test";
import assert from "node:assert/strict";
import { createSignal } from "../src/signal-model.js";
import { analyzeSignal, cyclicAutocorrelation, detectSignals, estimateCarrier, estimateSpectrum, estimateSymbolRate, spectralCorrelation, assessSynchronization } from "../src/uase.js";
import { createDefaultDecoderRegistry } from "../src/builtin-decoders.js";

function rng(seed=0x12345678){let x=seed>>>0;return()=>{x^=x<<13;x^=x>>>17;x^=x<<5;return (x>>>0)/0x100000000;};}
function makeIq(n,rate,fn,noise=0,seed=1,centerFrequencyHz=145_000_000){
 const random=rng(seed),i=new Float64Array(n),q=new Float64Array(n);
 for(let k=0;k<n;k++){const z=fn(k);i[k]=z[0]+(random()-.5)*noise;q[k]=z[1]+(random()-.5)*noise;}
 return createSignal({i,q,sampleRate:rate,centerFrequencyHz,source:"uase-deterministic-vector"});
}
function tone(n,rate,frequency,amplitude=1){return makeIq(n,rate,k=>{const p=2*Math.PI*frequency*k/rate;return[amplitude*Math.cos(p),amplitude*Math.sin(p)];});}

test("UASE spectrum estimator handles arbitrary capture lengths with overlapped Welch frames",()=>{
 const s=tone(3000,8192,640),spec=estimateSpectrum(s,{fftSize:1024,hopSize:512});
 assert.equal(spec.frames,4);assert.equal(spec.binWidthHz,8);assert.equal(spec.power.length,1024);
 const peak=spec.power.indexOf(Math.max(...spec.power));assert.ok(Math.abs(spec.frequency[peak]-640)<=8);
});

test("adaptive detector identifies a carrier offset and absolute RF center frequency",()=>{
 const s=tone(4096,8192,1376,.7),d=detectSignals(s,{fftSize:1024,thresholdDb:8,minSnrDb:8});
 assert.ok(d.signals.length>=1);assert.ok(Math.abs(d.signals[0].centerOffsetHz-1376)<=16);
 assert.ok(Math.abs(d.signals[0].centerFrequencyHz-(145_000_000+1376))<=16);
 assert.ok(d.signals[0].confidence>0&&d.signals[0].confidence<1);
});

test("detector resolves separated overlapping emissions as distinct candidates",()=>{
 const s=makeIq(8192,8192,k=>{const a=2*Math.PI*512*k/8192,b=2*Math.PI*(-1536)*k/8192;return[.5*Math.cos(a)+.4*Math.cos(b),.5*Math.sin(a)+.4*Math.sin(b)];});
 const d=detectSignals(s,{fftSize:1024,thresholdDb:8,minSnrDb:8,minBins:2});
 assert.ok(d.signals.length>=2,JSON.stringify(d.signals));
 const centers=d.signals.map(x=>x.centerOffsetHz).sort((a,b)=>a-b);
 assert.ok(centers.some(x=>Math.abs(x+1536)<24));assert.ok(centers.some(x=>Math.abs(x-512)<24));
});

test("weak emission remains detectable above deterministic additive noise",()=>{
 const s=tone(8192,8192,1000,.08);
 const noisy=makeIq(8192,8192,k=>{const p=2*Math.PI*1000*k/8192;return[.08*Math.cos(p),.08*Math.sin(p)];},.025,0x55aa);
 const d=detectSignals(noisy,{fftSize:1024,thresholdDb:7,minSnrDb:6});
 assert.ok(d.signals.length>=1);
 assert.ok(d.signals[0].snrDb>6);
});

test("noise-only input does not produce a confident emission",()=>{
 const noise=makeIq(4096,8192,()=>[0,0],.5,0xabcdef);
 const d=detectSignals(noise,{fftSize:1024,thresholdDb:10,minSnrDb:10,minBins:3});
 assert.equal(d.signals.length,0);
});

test("cyclic autocorrelation exposes a known AM envelope cycle",()=>{
 const rate=8192,n=8192,mod=128;
 const s=makeIq(n,rate,k=>{const a=1+.6*Math.cos(2*Math.PI*mod*k/rate),p=2*Math.PI*1000*k/rate;return[a*Math.cos(p),a*Math.sin(p)];});
 const c=cyclicAutocorrelation(s,{alphaHz:mod,lagSamples:0,component:"power"});
 assert.ok(c.coherence>.1,c.coherence);assert.ok(c.magnitude>0);
 const off=cyclicAutocorrelation(s,{alphaHz:mod+37,lagSamples:0,component:"power"});
 assert.ok(c.coherence>off.coherence);
});

test("spectral correlation returns finite SCF slice and a non-flat feature",()=>{
 const s=makeIq(2048,8192,k=>{const a=1+.5*Math.cos(2*Math.PI*128*k/8192),p=2*Math.PI*900*k/8192;return[a*Math.cos(p),a*Math.sin(p)];});
 const scf=spectralCorrelation(s,{alphaHz:128,maxLag:24});
 assert.equal(scf.frequency.length,64);assert.ok(scf.magnitude.every(Number.isFinite));assert.ok(scf.peakToMean>1);
});

test("carrier estimator tracks frequency offset and synchronization coherence",()=>{
 const s=tone(2048,16000,-2300);
 const carrier=estimateCarrier(s);
 assert.ok(Math.abs(carrier.offsetHz+2300)<1e-8);assert.ok(carrier.coherence>.999999);
 const sync=assessSynchronization(s);
 assert.equal(sync.carrierLocked,true);assert.ok(Math.abs(sync.carrierOffsetHz+2300)<1e-8);
});

test("envelope-cycle symbol-rate estimator reports a supported candidate",()=>{
 const rate=8192,n=8192,clock=256;
 const s=makeIq(n,rate,k=>{const a=1+.5*Math.cos(2*Math.PI*clock*k/rate);const p=2*Math.PI*1200*k/rate;return[a*Math.cos(p),a*Math.sin(p)];});
 const r=estimateSymbolRate(s,{minRateHz:64,maxRateHz:512});
 assert.equal(r.candidateHz,clock);assert.ok(r.confidence>.15);
});

test("UASE selects a compatible decoder only after detection and confidence screening",()=>{
 const rate=8192,n=4096;
 const am=makeIq(n,rate,k=>{const a=1+.65*Math.sin(2*Math.PI*128*k/rate),p=2*Math.PI*900*k/rate;return[a*Math.cos(p),a*Math.sin(p)];});
 const registry=createDefaultDecoderRegistry();
 const result=analyzeSignal(am,{registry,fftSize:1024,thresholdDb:7,minSnrDb:6,classificationThreshold:.65,alphaHzCandidates:[128]});
 assert.equal(result.state,"ready");assert.ok(result.detection.signalCount>=1);
 assert.equal(result.modulation.modulation,"AM");assert.equal(result.decoder.state,"candidate");assert.equal(result.decoder.id,"am-envelope");
 assert.equal(result.cyclic.length,1);assert.ok(result.synchronization.carrierLocked);
});

test("UASE reports no decoder for noise-only and insufficient captures",()=>{
 const registry=createDefaultDecoderRegistry(),noise=makeIq(2048,8192,()=>[0,0],.5,123);
 const result=analyzeSignal(noise,{registry,fftSize:1024,thresholdDb:12,minSnrDb:12});
 assert.equal(result.detection.signalCount,0);assert.equal(result.decoder.state,"unsupported");
 assert.equal(analyzeSignal(tone(32,8192,100),{registry,fftSize:1024}).state,"insufficient-data");
});

test("UASE refuses decoder selection and synchronization lock for overlapping emissions",()=>{
 const s=makeIq(8192,8192,k=>{const a=2*Math.PI*512*k/8192,b=2*Math.PI*(-1536)*k/8192;return[.5*Math.cos(a)+.4*Math.cos(b),.5*Math.sin(a)+.4*Math.sin(b)];});
 const result=analyzeSignal(s,{registry:createDefaultDecoderRegistry(),fftSize:1024,thresholdDb:8,minSnrDb:8});
 assert.ok(result.detection.signalCount>=2);
 assert.equal(result.decoder.state,"unsupported");
 assert.match(result.decoder.reason,/Multiple emissions/);
 assert.equal(result.synchronization.carrierLocked,false);
});
test("UASE validates FFT configuration and handles captures shorter than analysis window",()=>{
 const s=tone(32,8192,100);
 assert.equal(analyzeSignal(s,{fftSize:1024}).state,"insufficient-data");
 assert.throws(()=>analyzeSignal(tone(128,8192,100),{fftSize:32}),/at least 64/);
});
