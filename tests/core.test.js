import test from "node:test";
import assert from "node:assert/strict";
import { fft, isPowerOfTwo, processIqChunks, spectrum, StreamingIqProcessor, windowCoefficients } from "../src/dsp.js";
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
  assert.ok(Math.abs(out.real[k]-n)<1e-8);assert.ok(Math.abs(out.imag[k])<1e-8);assert.deepEqual(re,original);
});
test("FFT rejects invalid vectors, unequal lengths, and non-finite samples",()=>{
  assert.throws(()=>fft([1,2,3]),/power of two/);assert.throws(()=>fft([1,2],[0]),/equal lengths/);
  assert.throws(()=>fft([1,NaN]),/non-finite/);assert.throws(()=>fft(null),/array-like/);
});
test("rectangular-window coherent complex tone calibrates to 0 dBFS",()=>{
  const n=1024,k=73,i=new Float64Array(n),q=new Float64Array(n);
  for(let t=0;t<n;t++){i[t]=Math.cos(2*Math.PI*k*t/n);q[t]=Math.sin(2*Math.PI*k*t/n);}
  const s=spectrum({i,q},48000,{window:"rect"}),peak=s.powerDbfs.indexOf(Math.max(...s.powerDbfs));
  assert.equal(s.frequencies[peak],k*48000/n);assert.ok(Math.abs(s.powerDbfs[peak])<1e-10);
  assert.ok(Math.abs(s.amplitudeDbfs[peak])<1e-10);assert.equal(s.coherentGain,1);assert.equal(s.enbwBins,1);
});
test("Hann coherent-gain correction restores a bin-centred tone amplitude",()=>{
  const n=1024,k=41,i=new Float64Array(n),q=new Float64Array(n);
  for(let t=0;t<n;t++){i[t]=0.5*Math.cos(2*Math.PI*k*t/n);q[t]=0.5*Math.sin(2*Math.PI*k*t/n);}
  const s=spectrum({i,q},96000),peak=s.powerDbfs.indexOf(Math.max(...s.powerDbfs));
  assert.ok(Math.abs(s.powerDbfs[peak]-20*Math.log10(.5))<0.02);
  assert.ok(Math.abs(s.coherentGain-(n-1)/(2*n))<1e-12);
  assert.ok(Math.abs(s.enbwBins-1.501466275659824)<1e-9);
  assert.ok(Math.abs(s.enbwHz-s.enbwBins*96000/n)<1e-12);
});
test("PSD calibration follows Parseval integrated power for rectangular window",()=>{
  const n=512,rate=512,i=new Float64Array(n),q=new Float64Array(n);
  for(let t=0;t<n;t++){i[t]=.3*Math.cos(2*Math.PI*17*t/n);q[t]=.3*Math.sin(2*Math.PI*17*t/n);}
  const s=spectrum({i,q},rate,{window:"rect"});
  const integrated=s.psdDbfsPerHz.reduce((sum,db)=>sum+10**(db/10)*s.binWidthHz,0);
  assert.ok(Math.abs(integrated-.09)<1e-10);
});
test("window coefficients expose expected sums and validate arguments",()=>{
  assert.deepEqual([...windowCoefficients(4,"rect")],[1,1,1,1]);
  const w=windowCoefficients(5,"hann");assert.equal(w[0],0);assert.equal(w[4],0);
  assert.throws(()=>windowCoefficients(0),/positive integer/);assert.throws(()=>windowCoefficients(8,"bad"),/Window/);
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
  assert.throws(()=>spectrum({i:[1],q:[]},1),/equal lengths/);assert.throws(()=>spectrum({i:[1],q:[0]},0),/Sample rate/);
  assert.throws(()=>spectrum({i:[1],q:[0]},1,{window:"blackman"}),/Window/);assert.throws(()=>spectrum({i:[NaN],q:[0]},1),/non-finite/);
});
test("chunk processing emits overlapping frames with sample offsets and bounded frame size",()=>{
  const n=1024,rate=1024,i=new Float64Array(n+128),q=new Float64Array(n+128);
  for(let t=0;t<i.length;t++){i[t]=Math.cos(2*Math.PI*32*t/n);q[t]=Math.sin(2*Math.PI*32*t/n);}
  const frames=[...processIqChunks({i,q},rate,{chunkSize:256,hopSize:128,window:"rect"})];
  assert.equal(frames.length,8);assert.deepEqual(frames.map(f=>f.startSample),[0,128,256,384,512,640,768,896]);
  assert.equal(frames[1].centerTimeSeconds,.25);
  for(const frame of frames){assert.equal(frame.spectrum.fftSize,256);assert.ok(Math.abs(Math.max(...frame.spectrum.powerDbfs))<1e-9);}
});
test("chunk processing drops incomplete tail and validates chunk settings eagerly",()=>{
  const iq={i:new Float64Array(300),q:new Float64Array(300)};
  assert.equal([...processIqChunks(iq,48000,{chunkSize:256})].length,1);
  assert.throws(()=>[...processIqChunks(iq,48000,{chunkSize:200})],/power of two/);
  assert.throws(()=>[...processIqChunks(iq,48000,{chunkSize:256,hopSize:0})],/hopSize/);
  assert.throws(()=>[...processIqChunks(iq,48000,{chunkSize:256,window:"nope"})],/Window/);
});
test("IQ text parser supports CSV, whitespace and semicolon pairs",()=>{
  const x=parseIqText("# header\n1,0\n-0.5 0.25\n0;1");assert.deepEqual([...x.i],[1,-.5,0]);assert.deepEqual([...x.q],[0,.25,1]);
});
test("IQ text parser rejects malformed rows, empty input and sample limit overflow",()=>{
  assert.throws(()=>parseIqText("1,nope"),/Non-numeric/);assert.throws(()=>parseIqText("1,2,3"),/exactly two/);
  assert.throws(()=>parseIqText("# only comment"),/No IQ samples/);assert.throws(()=>parseIqText("1,2\n3,4",{maxSamples:1}),/sample limit/);
  assert.throws(()=>parseIqText("1,2",{sampleRate:0}),/Sample rate/);
});
test("Float32 LE and Int16 LE binary import are decoded and normalized",()=>{
  const f=new ArrayBuffer(8),fv=new DataView(f);fv.setFloat32(0,.25,true);fv.setFloat32(4,-.5,true);
  const a=parseIqBinary(f);assert.equal(a.i[0],.25);assert.equal(a.q[0],-.5);
  const b=new ArrayBuffer(8),v=new DataView(b);v.setInt16(0,16384,true);v.setInt16(2,-16384,true);v.setInt16(4,-32768,true);v.setInt16(6,32767,true);
  const x=parseIqBinary(b,{format:"int16le"});assert.equal(x.i[0],.5);assert.equal(x.q[0],-.5);assert.equal(x.i[1],-1);assert.ok(x.q[1]<1&&x.q[1]>.9999);
});
test("UInt8 offset-binary IQ is centered and normalized",()=>{
  const x=parseIqBinary(new Uint8Array([0,127,128,255]).buffer,{format:"uint8"});
  assert.equal(x.i[0],-1);assert.ok(Math.abs(x.q[0]+1/255)<1e-12);assert.ok(Math.abs(x.i[1]-1/255)<1e-12);assert.equal(x.q[1],1);
});
test("binary importer rejects partial pairs, unsupported formats and size overflow",()=>{
  assert.throws(()=>parseIqBinary(new ArrayBuffer(3)),/complete interleaved/);assert.throws(()=>parseIqBinary(new ArrayBuffer(2),{format:"int8"}),/Unsupported/);
  assert.throws(()=>parseIqBinary(new ArrayBuffer(16),{maxSamples:1}),/sample limit/);assert.throws(()=>parseIqBinary(new ArrayBuffer(8),{sampleRate:-1}),/Sample rate/);
});
test("receiver adapter lifecycle returns synthetic IQ samples",async()=>{
  const manager=new ReceiverManager();manager.register(createSyntheticAdapter());await manager.connect("synthetic-demo");const x=await manager.read(64);
  assert.equal(manager.state,"connected");assert.equal(x.i.length,64);await manager.disconnect();assert.equal(manager.state,"closed");
});
test("plugin manager isolates failures and unregisters plugins",async()=>{
  const manager=new PluginManager();manager.register({id:"ok",process:x=>x+1});manager.register({id:"bad",process(){throw Error("boom");}});
  const results=await manager.run(2);assert.deepEqual(results.map(x=>x.ok),[true,false]);assert.equal(manager.list().find(x=>x.id==="bad").errors,1);
  assert.equal(manager.unregister("ok"),true);assert.equal(manager.list().length,1);
});

test("streaming processor is invariant to arbitrary input block boundaries",()=>{
  const length=1500,fftSize=256,hopSize=96,rate=48000,i=new Float64Array(length),q=new Float64Array(length);
  for(let n=0;n<length;n++){i[n]=.7*Math.cos(2*Math.PI*37*n/fftSize);q[n]=.7*Math.sin(2*Math.PI*37*n/fftSize);}
  const run=(parts)=>{
    const p=new StreamingIqProcessor(rate,{fftSize,hopSize,maxBufferedSamples:512,maxFramesPerPush:3,window:"hann"});
    const frames=[];let offset=0;
    for(const size of parts){
      let end=Math.min(length,offset+size);
      while(offset<end){
        const result=p.push(i.subarray(offset,end),q.subarray(offset,end));
        offset+=result.acceptedSamples;frames.push(...result.frames);
        if(result.acceptedSamples===0 && result.frames.length===0)throw Error("stream made no progress");
      }
    }
    while(offset<length){
      const r=p.push(i.subarray(offset),q.subarray(offset));offset+=r.acceptedSamples;frames.push(...r.frames);
      if(r.acceptedSamples===0&&r.frames.length===0)throw Error("stream made no progress");
    }
    while(p.bufferedSamples>=fftSize)frames.push(...p.push(new Float64Array(0),new Float64Array(0)).frames);
    return frames;
  };
  const whole=run([length]),split=run([1,17,255,3,400,64,2,511,247]);
  assert.equal(split.length,whole.length);
  for(let n=0;n<whole.length;n++){
    assert.equal(split[n].startSample,whole[n].startSample);
    assert.deepEqual(split[n].spectrum.powerDbfs,whole[n].spectrum.powerDbfs);
  }
});
test("streaming processor preserves overlapping samples and frame timestamps",()=>{
  const p=new StreamingIqProcessor(8,{fftSize:8,hopSize:3,maxBufferedSamples:12,maxFramesPerPush:8,window:"rect"});
  const i=Float64Array.from({length:14},(_,n)=>n),q=new Float64Array(14);
  const a=p.push(i.subarray(0,5),q.subarray(0,5));assert.equal(a.frames.length,0);
  const b=p.push(i.subarray(5),q.subarray(5));
  assert.deepEqual(b.frames.map(f=>f.startSample),[0,3,6]);
  assert.equal(b.frames[0].centerTimeSeconds,.5);
  assert.equal(b.frames[2].spectrum.fftSize,8);
  assert.equal(p.bufferedSamples,5);
});
test("streaming processor applies backpressure without dropping input and bounds its ring",()=>{
  const p=new StreamingIqProcessor(10,{fftSize:8,hopSize:4,maxBufferedSamples:16,maxFramesPerPush:1,window:"rect"});
  const i=Float64Array.from({length:40},(_,n)=>n),q=new Float64Array(40);
  let offset=0,frames=[];
  let r=p.push(i,q);offset+=r.acceptedSamples;frames.push(...r.frames);
  assert.equal(r.backpressure,true);assert.equal(r.acceptedSamples,16);assert.ok(r.bufferedSamples<=16);
  while(offset<i.length){
    r=p.push(new Float64Array(0),new Float64Array(0));frames.push(...r.frames);
    r=p.push(i.subarray(offset),q.subarray(offset));offset+=r.acceptedSamples;frames.push(...r.frames);
    assert.ok(r.bufferedSamples<=16);
    if(r.acceptedSamples===0&&r.frames.length===0)throw Error("backpressure stalled");
  }
  while(p.bufferedSamples>=8){r=p.push(new Float64Array(0),new Float64Array(0));frames.push(...r.frames);}
  assert.equal(p.totalAcceptedSamples,40);assert.deepEqual(frames.map(f=>f.startSample),[0,4,8,12,16,20,24,28,32]);
});
test("streaming processor reset clears overlap, counters and restarts sample numbering",()=>{
  const p=new StreamingIqProcessor(100,{fftSize:8,hopSize:4,maxBufferedSamples:16,window:"rect"});
  const i=Float64Array.from({length:6},(_,n)=>n),q=new Float64Array(6);
  p.push(i,q);assert.equal(p.bufferedSamples,6);assert.equal(p.totalAcceptedSamples,6);
  p.reset();assert.equal(p.bufferedSamples,0);assert.equal(p.totalAcceptedSamples,0);assert.equal(p.framesEmitted,0);
  const r=p.push(Float64Array.from({length:8},(_,n)=>n+20),new Float64Array(8));
  assert.equal(r.frames[0].startSample,0);assert.equal(p.framesEmitted,1);
});
test("streaming processor validates block pairs and configuration",()=>{
  assert.throws(()=>new StreamingIqProcessor(0),/Sample rate/);
  assert.throws(()=>new StreamingIqProcessor(1,{fftSize:12}),/power of two/);
  assert.throws(()=>new StreamingIqProcessor(1,{fftSize:8,maxBufferedSamples:7}),/at least fftSize/);
  const p=new StreamingIqProcessor(1,{fftSize:8});
  assert.throws(()=>p.push([1,2],[1]),/equal lengths/);
  assert.throws(()=>p.push([1,NaN],[0,0]),/non-finite/);
});
