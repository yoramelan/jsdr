import test from "node:test";
import assert from "node:assert/strict";
import { fft, spectrum } from "../src/dsp.js";
import { parseIqBinary, parseIqText } from "../src/iq.js";
import { PluginManager } from "../src/plugins.js";
import { ReceiverManager, createSyntheticAdapter } from "../src/receiver.js";

test("FFT computes a bin-centred complex tone", () => {
  const n=256, k=19, re=new Float64Array(n), im=new Float64Array(n);
  for(let t=0;t<n;t++){re[t]=Math.cos(2*Math.PI*k*t/n);im[t]=Math.sin(2*Math.PI*k*t/n);}
  const out=fft(re,im);
  assert.ok(Math.abs(out.real[k]-n)<1e-8);
  assert.ok(Math.abs(out.imag[k])<1e-8);
});

test("spectrum frequency axis is ascending and tone bin is correct", () => {
  const n=256, rate=256, k=19, i=new Float64Array(n), q=new Float64Array(n);
  for(let t=0;t<n;t++){i[t]=Math.cos(2*Math.PI*k*t/n);q[t]=Math.sin(2*Math.PI*k*t/n);}
  const s=spectrum({i,q},rate,{window:"rect"});
  assert.ok(s.frequencies.every((v,n)=>n===0||v>s.frequencies[n-1]));
  const peak=s.powerDb.indexOf(Math.max(...s.powerDb));
  assert.equal(s.frequencies[peak],k);
});

test("IQ text parser handles CSV and rejects malformed rows",()=>{
  const x=parseIqText("# header\n1,0\n-0.5 0.25");
  assert.deepEqual([...x.i],[1,-.5]);assert.deepEqual([...x.q],[0,.25]);
  assert.throws(()=>parseIqText("1,nope"),/Non-numeric/);
});

test("binary parsers validate pairs and decode Float32 LE",()=>{
  const b=new ArrayBuffer(8),v=new DataView(b);v.setFloat32(0,.25,true);v.setFloat32(4,-.5,true);
  const x=parseIqBinary(b);assert.equal(x.i[0],.25);assert.equal(x.q[0],-.5);
  assert.throws(()=>parseIqBinary(new ArrayBuffer(3)),/complete interleaved/);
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
  const results=await manager.run(2);
  assert.deepEqual(results.map(x=>x.ok),[true,false]);
  assert.equal(manager.list().find(x=>x.id==="bad").errors,1);
  assert.equal(manager.unregister("ok"),true);assert.equal(manager.list().length,1);
});
