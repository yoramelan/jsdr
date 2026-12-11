import test from "node:test";
import assert from "node:assert/strict";
import { createSignal, SIGNAL_STATES, MODULATIONS } from "../src/signal-model.js";
import { recognizeModulation } from "../src/modulation.js";
import { demodulateAM, demodulateFM, demodulateSSB, demodulateCW, demodulate2FSK, demodulatePSK, demodulateOFDMSymbol } from "../src/demodulators.js";
import { DecoderRegistry, DECODER_API_VERSION } from "../src/decoder-registry.js";
import { createDefaultDecoderRegistry } from "../src/builtin-decoders.js";

function iq(length, sampleRate, fn) {
  const i=new Float64Array(length),q=new Float64Array(length);
  for(let n=0;n<length;n++){const z=fn(n);i[n]=z[0];q[n]=z[1];}
  return {i,q,sampleRate,source:"deterministic-test"};
}

test("universal signal schema validates vectors, sample rate, metadata and frequency",()=>{
  const signal=createSignal({...iq(64,48000,n=>[Math.cos(n),Math.sin(n)]),centerFrequencyHz:144_800_000,metadata:{band:"VHF"}});
  assert.equal(signal.schema,"aurora.signal/1.0");assert.equal(signal.centerFrequencyHz,144_800_000);assert.equal(signal.metadata.band,"VHF");
  assert.ok(Object.isFrozen(signal)&&Object.isFrozen(signal.metadata));
  assert.throws(()=>createSignal({i:new Float64Array([1]),q:new Float64Array(0),sampleRate:1}),/equal lengths/);
  assert.throws(()=>createSignal({i:new Float64Array([NaN]),q:new Float64Array([0]),sampleRate:1}),/non-finite/);
  assert.throws(()=>createSignal({i:new Float64Array([1]),q:new Float64Array([0]),sampleRate:0}),/sampleRate/);
});

test("modulation screening returns ranked confidence hypotheses without claiming protocol decode",()=>{
  const n=1024,rate=48000;
  const am=iq(n,rate,k=>{const a=1+.6*Math.sin(2*Math.PI*5*k/n),p=2*Math.PI*100*k/n;return[a*Math.cos(p),a*Math.sin(p)];});
  const result=recognizeModulation(am);
  assert.equal(result.state,"ready");assert.equal(result.modulation,"AM");assert.ok(result.confidence>=.35&&result.confidence<=1);
  assert.ok(result.candidates.length>=3);assert.match(result.reason,/not a protocol decode/);
  assert.equal(recognizeModulation(iq(12,rate,()=>[1,0])).state,"insufficient-data");
  const unknown=recognizeModulation(iq(n,rate,()=>[0,0]),{minimumConfidence:.9});
  assert.equal(unknown.modulation,"unknown");
});

test("AM envelope demodulator recovers a known modulation envelope",()=>{
  const n=512,rate=48000,mod=7;
  const signal=iq(n,rate,k=>{const a=1+.5*Math.sin(2*Math.PI*mod*k/n),p=2*Math.PI*90*k/n;return[a*Math.cos(p),a*Math.sin(p)];});
  const result=demodulateAM(signal);
  assert.equal(result.state,"decoded");assert.equal(result.audio.length,n);assert.equal(result.method,"complex-envelope-detector");
  const corr=result.audio.reduce((s,v,k)=>s+v*Math.sin(2*Math.PI*mod*k/n),0);
  assert.ok(corr>100);
});

test("FM quadrature discriminator returns known instantaneous frequency",()=>{
  const n=512,rate=48000,freq=1200;
  const signal=iq(n,rate,k=>{const p=2*Math.PI*freq*k/rate;return[Math.cos(p),Math.sin(p)];});
  const result=demodulateFM(signal);
  assert.equal(result.state,"decoded");assert.equal(result.discriminatorHz.length,n-1);
  for(const hz of result.discriminatorHz)assert.ok(Math.abs(hz-freq)<1e-8);
});

test("SSB and CW product detectors require explicit oscillator configuration",()=>{
  const signal=iq(128,8000,k=>{const p=2*Math.PI*500*k/8000;return[Math.cos(p),Math.sin(p)];});
  assert.throws(()=>demodulateSSB(signal,{sideband:"bad"}),/SSB requires/);
  assert.equal(demodulateSSB(signal,{bfoHz:500,sideband:"usb"}).state,"decoded");
  assert.equal(demodulateCW(signal,{bfoHz:500}).state,"decoded");
  assert.throws(()=>demodulateCW(signal,{bfoHz:0}),/positive/);
});

test("2-FSK slicer emits deterministic bits from known frequency-shifted symbols",()=>{
  const rate=8000,sps=16,bits=[0,1,1,0],freqs=bits.map(b=>b?1000:-1000);
  let phase=0;const signal=iq(bits.length*sps,rate,k=>{const f=freqs[Math.floor(k/sps)];const z=[Math.cos(phase),Math.sin(phase)];phase+=2*Math.PI*f/rate;return z;});
  const result=demodulate2FSK(signal,{samplesPerSymbol:sps,thresholdHz:0});
  assert.equal(result.state,"decoded");assert.deepEqual([...result.bits],bits);
});

test("coherent BPSK and QPSK symbol slicers return configured bit streams",()=>{
  const bpsk=iq(8,8000,k=>{const symbol=[0,0,1,1][Math.floor(k/2)];const p=symbol?Math.PI:0;return[Math.cos(p),Math.sin(p)];});
  assert.deepEqual([...demodulatePSK(bpsk,{samplesPerSymbol:2,order:2}).bits],[0,0,1,1]);
  const phases=[0,Math.PI/2,Math.PI,3*Math.PI/2];
  const qpsk=iq(4,8000,k=>[Math.cos(phases[k]),Math.sin(phases[k])]);
  assert.deepEqual([...demodulatePSK(qpsk,{order:4}).bits],[0,0,0,1,1,0,1,1]);
});

test("configured OFDM FFT symbol demapper extracts known carrier bits and validates setup",()=>{
  const signal=iq(8,8000,()=>[1,0]);
  const result=demodulateOFDMSymbol(signal,{fftSize:8,activeBins:[0],order:2});
  assert.equal(result.state,"decoded");assert.deepEqual([...result.bits],[0]);
  assert.equal(demodulateOFDMSymbol(iq(3,8000,()=>[1,0]),{fftSize:8}).state,"insufficient-data");
  assert.throws(()=>demodulateOFDMSymbol(signal,{fftSize:7}),/Invalid OFDM/);
});

test("versioned decoder registry discovers capabilities and isolates decoder failures",async()=>{
  const registry=createDefaultDecoderRegistry(),caps=registry.discover();
  assert.ok(caps.some(x=>x.modulation==="AM"&&x.capabilities.includes("analog-audio")));
  assert.ok(caps.some(x=>x.modulation==="OFDM"));
  assert.equal(DECODER_API_VERSION,"1.0.0");
  assert.equal(registry.discover({modulation:"FM"}).length,1);
  const input=createSignal(iq(128,48000,k=>{const p=2*Math.PI*400*k/48000;return[Math.cos(p),Math.sin(p)];}));
  const decoded=await registry.decode("am-envelope",input);
  assert.equal(decoded.state,"decoded");assert.equal(decoded.decoderVersion,"1.0.0");
  registry.register({id:"test.failure",version:"1.2.0",apiVersion:"1.0.0",modulation:"AM",decode(){throw Error("bad frame");}});
  const corrupt=await registry.decode("test.failure",input);
  assert.equal(corrupt.state,"corrupt");assert.match(corrupt.reason,/bad frame/);
  assert.equal(registry.listAll().find(x=>x.id==="test.failure").failures,1);
});

test("decoder registry enforces semantic API compatibility, uniqueness and enable controls",async()=>{
  const registry=new DecoderRegistry(),decoder={id:"test.am",version:"1.0.0",apiVersion:"1.0.0",modulation:"AM",decode:()=>({state:"decoded",confidence:.9})};
  registry.register(decoder);
  assert.throws(()=>registry.register(decoder),/already registered/);
  assert.throws(()=>registry.register({...decoder,id:"bad.version",apiVersion:"2.0.0"}),/incompatible/);
  assert.throws(()=>registry.register({...decoder,id:"bad.mod",modulation:"unknown"}),/supported modulation/);
  registry.setEnabled("test.am",false);
  assert.equal((await registry.decode("test.am",{})).state,"unsupported");
  assert.equal(registry.discover().length,0);
  assert.equal(registry.unregister("test.am"),true);
});

test("decoder registry explicitly distinguishes encrypted, corrupt, unsupported and malformed outputs",async()=>{
  const registry=createDefaultDecoderRegistry();
  const base=iq(32,8000,()=>[1,0]);
  assert.equal((await registry.decode("am-envelope",{...base,metadata:{encrypted:true}})).state,"encrypted");
  assert.equal((await registry.decode("am-envelope",{...base,metadata:{corrupt:true}})).state,"corrupt");
  assert.equal((await registry.decode("not-installed",base)).state,"unsupported");
  const invalid=new DecoderRegistry();
  invalid.register({id:"bad.output",version:"1.0.0",apiVersion:"1.0.0",modulation:"AM",decode:()=>({state:"decoded"})});
  assert.equal((await invalid.decode("bad.output",base)).state,"corrupt");
  assert.deepEqual(SIGNAL_STATES,["ready","decoded","unsupported","encrypted","corrupt","insufficient-data"]);
  assert.ok(MODULATIONS.includes("OFDM")&&MODULATIONS.includes("8PSK"));
});
