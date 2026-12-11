import test from "node:test";
import assert from "node:assert/strict";
import { fft, isPowerOfTwo, spectrum } from "../src/dsp.js";
import { parseIqBinary, parseIqText } from "../src/iq.js";
import { PluginManager } from "../src/plugins.js";
import { ReceiverManager, createSyntheticAdapter } from "../src/receiver.js";

test("power-of-two helper rejects invalid and unsafe lengths",()=>{
  assert.equal(isPowerOfTwo(1),true);assert.equal(isPowerOfTwo(1024),true);
  for(const n of [0,-2,3,NaN,Infinity,2.5,Number.MAX_SAFE_INTEGER])assert.equal(isPowerOfTwo(n),false);
});

test("FFT computes a bin-centred complex tone without mutating input",()=>{
  const n=256,k=19,re=new Float64Array(n),im=new Float64Array(n);
  for(let t=0;t<n;t++){re[t]=Math.cos(2*Math.PI*k*t/n);im[t]=Math.sin(2*Math.PI*k*t/n);}
  const original=re.slice(),out=fft(re,im);
  assert.ok(Math.abs(out.real[k]-n)<1e-8);assert.ok(Math.abs(out.imag[k])<1e-8);
  assert.deepEqual(re,original);
});

test("FFT rejects invalid vectors, unequal lengths, and non-finite samples",()=>{
  assert.throws(()=>fft([1,2,3]),/power of two/);
  assert.throws(()=>fft([1,2],[0]),/equal lengths/);
  assert.throws(()=>fft([1,NaN]),/non-finite/);
  assert.throws(()=>fft(null),/array-like/);
});

test("spectrum frequency axis is ascending and complex tone bin is correct",()=>{
  const n=256,rate=256,k=19,i=new Float64Array(n),q=new Float64Array(n);
  for(let t=0;t<n;t++){i[t]=Math.cos(2*Math.PI*k*t/n);q[t]=Math.sin(2*Math.PI*k*t/n);}
  const s=spectrum({i,q},rate,{window:"rect"});
  assert.ok(s.frequencies.every((v,n)=>n===0||v>s.frequencies[n-1]));
  const peak=s.powerDb.indexOf(Math.max(...s.powerDb));assert.equal(s.frequencies[peak],k);
  assert.equal(s.frequencies[0],-128);assert.equal(s.frequencies[n-1],127);
});

test("spectrum rejects mismatched IQ, invalid rate, window and samples",()=>{
  assert.throws(()=>spectrum({i:[1],q:[]},1),/equal lengths/);
  assert.throws(()=>spectrum({i:[1],q:[0]},0),/Sample rate/);
  assert.throws(()=>spectrum({i:[1],q:[0] },1,{window:"blackman"}),/Window/);
  assert.throws(()=>spectrum({i:[NaN],q:[0]},1),/non-finite/);
});

test("IQ text parser supports CSV, whitespace and semicolon pairs",()=>{
  const x=parseIqText("# header\n1,0\n-0.5 0.25\n0;1");
  assert.deepEqual([...x.i],[1,-.5,0]);assert.deepEqual([...x.q],[0,.25,1]);
});

test("IQ text parser rejects malformed rows, empty input and sample limit overflow",()=>{
  assert.throws(()=>parseIqText("1,nope"),/Non-numeric/);
  assert.throws(()=>parseIqText("1,2,3"),/exactly two/);
  assert.throws(()=>parseIqText("# only comment"),/No IQ samples/);
  assert.throws(()=>parseIqText("1,2\n3,4",{maxSamples:1}),/sample limit/);
  assert.throws(()=>parseIqText("1,2",{sampleRate:0}),/Sample rate/);
});

test("Float32 LE and Int16 LE binary import are decoded and normalized",()=>{
  const f=new ArrayBuffer(8),fv=new DataView(f);fv.setFloat32(0,.25,true);fv.setFloat32(4,-.5,true);
  const a=parseIqBinary(f);assert.equal(a.i[0],.25);assert.equal(a.q[0],-.5);
  const b=new ArrayBuffer(8),v=new DataView(b);v.setInt16(0,16384,true);v.setInt16(2,-16384,true);v.setInt16(4,-32768,true);v.setInt16(6,32767,true);
  const x=parseIqBinary(b,{format:"int16le"});
  assert.equal(x.i[0],.5);assert.equal(x.q[0],-.5);assert.equal(x.i[1],-1);
  assert.ok(x.q[1]<1&&x.q[1]>.9999);
});

test("UInt8 offset-binary IQ is centered and normalized",()=>{
  const x=parseIqBinary(new Uint8Array([0,127,128,255]).buffer,{format:"uint8"});
  assert.equal(x.i[0],-1);assert.ok(Math.abs(x.q[0]+1/255)<1e-12);
  assert.ok(Math.abs(x.i[1]-1/255)<1e-12);assert.equal(x.q[1],1);
});

test("binary importer rejects partial pairs, unsupported formats and size overflow",()=>{
  assert.throws(()=>parseIqBinary(new ArrayBuffer(3)),/complete interleaved/);
  assert.throws(()=>parseIqBinary(new ArrayBuffer(2),{format:"int8"}),/Unsupported/);
  assert.throws(()=>parseIqBinary(new ArrayBuffer(16),{maxSamples:1}),/sample limit/);
  assert.throws(()=>parseIqBinary(new ArrayBuffer(8),{sampleRate:-1}),/Sample rate/);
});

test("receiver adapter lifecycle returns synthetic IQ samples",async()=>{
  const manager=new ReceiverManager();manager.register(createSyntheticAdapter());
  await manager.connect("synthetic-demo");const x=await manager.read(64);
  assert.equal(manager.state,"connected");assert.equal(x.i.length,64);
  await manager.disconnect();assert.equal(manager.state,"closed");
});

test("plugin manager isolates failures and unregisters plugins",async()=>{
  const manager=new PluginManager();manager.register({id:"ok",process:x=>x+1});
  manager.register({id:"bad",process(){throw Error("boom");}});
  const results=await manager.run(2);assert.deepEqual(results.map(x=>x.ok),[true,false]);
  assert.equal(manager.list().find(x=>x.id==="bad").errors,1);
  assert.equal(manager.unregister("ok"),true);assert.equal(manager.list().length,1);
});
