import { spectrum } from "./dsp.js";
import { StreamingIqSession } from "./streaming.js";
import { parseIqBinary, parseIqText, readIqFile } from "./iq.js";
import { PluginManager } from "./plugins.js";
import { createSyntheticAdapter, ReceiverManager } from "./receiver.js";

const $ = id => document.getElementById(id);
const state = { iq: null, source: "NO SOURCE" };
const plugins = new PluginManager();
const receivers = new ReceiverManager();
receivers.register(createSyntheticAdapter());
plugins.register({ id: "sample-stats", process: iq => ({ samples: iq.i.length, meanPower: iq.i.reduce((s, v, n) => s + v*v + iq.q[n]*iq.q[n], 0) / iq.i.length }) });

function setStatus(message) { $("status").textContent = message; }
function draw(result) {
  const canvas = $("spectrum"), ctx = canvas.getContext("2d"), { width, height } = canvas;
  ctx.clearRect(0, 0, width, height);
  ctx.strokeStyle = "#26364d"; ctx.lineWidth = 1;
  for (let n=1;n<5;n++){const y=n*height/5;ctx.beginPath();ctx.moveTo(0,y);ctx.lineTo(width,y);ctx.stroke();}
  const values=result.powerDb, min=-120, max=6;
  ctx.strokeStyle="#70d6c4";ctx.lineWidth=2;ctx.beginPath();
  values.forEach((v,n)=>{const x=n/(values.length-1)*width,y=height-(Math.max(min,Math.min(max,v))-min)/(max-min)*height;n?ctx.lineTo(x,y):ctx.moveTo(x,y);});
  ctx.stroke();
  const peakIndex=values.indexOf(Math.max(...values));
  $("peak").textContent = `Peak: ${(result.frequencies[peakIndex]/1000).toFixed(2)} kHz · ${values[peakIndex].toFixed(1)} dBFS`;
}
function showIq(iq, source) {
  state.iq=iq;state.source=source;
  const n=iq.i.length;
  $("sampleInfo").textContent=`${n.toLocaleString()} complex samples · ${iq.sampleRate.toLocaleString()} samples/s · ${iq.format}`;
  $("source").textContent=source;
  if (n>=2 && (n & (n-1))===0) draw(spectrum(iq,iq.sampleRate));
  else { $("peak").textContent="Peak: need power-of-two sample count"; const ctx=$("spectrum").getContext("2d");ctx.clearRect(0,0,1000,320); }
}
$("demo").addEventListener("click",async()=>{
  try{const info=await receivers.connect("synthetic-demo");const iq=await receivers.read(1024);showIq(iq,"SYNTHETIC DEMO");setStatus(`DEMO CONNECTED · ${info.sampleRate} S/s`);}
  catch(error){setStatus(`ERROR · ${error.message}`);}
});
$("file").addEventListener("change",async event=>{
  const file=event.target.files?.[0];if(!file)return;
  try{const sampleRate=Number($("sampleRate").value);const iq=await readIqFile(file,{sampleRate,format:$("format").value});showIq(iq,"USER FILE");setStatus("FILE IMPORTED · LOCAL ANALYSIS");}
  catch(error){setStatus(`IMPORT ERROR · ${error.message}`);}
});
$("runTests").addEventListener("click",async()=>{
  const results=[];
  const check=async(name,fn)=>{try{await fn();results.push({name,ok:true});}catch(error){results.push({name,ok:false,error:error.message});}};
  await check("FFT rejects non-power-of-two input",()=>{let threw=false;try{spectrum({i:new Float64Array(3),q:new Float64Array(3)},48000);}catch{threw=true;}if(!threw)throw Error("Expected validation error");});
  await check("IQ text parser reads pairs",()=>{const x=parseIqText("1,0\n0,1");if(x.i.length!==2||x.q[1]!==1)throw Error("Pair parse mismatch");});
  await check("FFT places a bin-centred tone at expected frequency",()=>{const n=256,rate=256,k=16,i=new Float64Array(n),q=new Float64Array(n);for(let t=0;t<n;t++){i[t]=Math.cos(2*Math.PI*k*t/n);q[t]=Math.sin(2*Math.PI*k*t/n);}const s=spectrum({i,q},rate,{window:"rect"});const p=s.powerDb.indexOf(Math.max(...s.powerDb));if(Math.abs(s.frequencies[p]-16)>1e-9)throw Error(`Expected +16 Hz, got ${s.frequencies[p]}`);});
  await check("Int16 binary importer normalizes signed samples",()=>{const b=new ArrayBuffer(8),v=new DataView(b);v.setInt16(0,16384,true);v.setInt16(2,-16384,true);v.setInt16(4,-32768,true);v.setInt16(6,32767,true);const x=parseIqBinary(b,{format:"int16le"});if(x.i[0]!==.5||x.q[0]!==-.5||x.i[1]!==-1)throw Error("Int16 scaling mismatch");});
  await check("Plugin errors are isolated",async()=>{plugins.register({id:"test-failing",process(){throw Error("expected");}});const r=await plugins.run({i:[1],q:[0]});if(!r.some(x=>x.id==="test-failing"&&!x.ok))throw Error("Failure not isolated");plugins.unregister("test-failing");});
  const list=$("testResults");list.replaceChildren();
  for(const result of results){const li=document.createElement("li");li.className=result.ok?"pass":"fail";li.textContent=`${result.ok?"PASS":"FAIL"} · ${result.name}${result.error?`: ${result.error}`:""}`;list.append(li);}
  const failed=results.filter(x=>!x.ok).length;setStatus(`SELF-TESTS · ${results.length-failed}/${results.length} PASSED`);
});


let streamSession = null;
let streamTimer = null;
function renderStreamMetrics(snapshot) {
  $("streamState").textContent = snapshot.running ? "RUNNING · SYNTHETIC IQ" : "STOPPED";
  $("streamBuffer").textContent = `${snapshot.bufferedSamples} / ${snapshot.bufferCapacity} samples`;
  $("streamAccepted").textContent = snapshot.totalAcceptedSamples.toLocaleString();
  $("streamFrames").textContent = snapshot.framesEmitted.toLocaleString();
  $("streamBackpressure").textContent = snapshot.backpressureEvents.toLocaleString();
  $("streamBlocks").textContent = snapshot.blocksGenerated.toLocaleString();
}
function stopStreamTimer() {
  if (streamTimer !== null) clearInterval(streamTimer);
  streamTimer = null;
}
function stopStreaming() {
  stopStreamTimer();
  if (streamSession) renderStreamMetrics(streamSession.stop());
}
function resetStreaming() {
  stopStreamTimer();
  const rate = Number($("sampleRate").value);
  if (!Number.isFinite(rate) || rate <= 0) { setStatus("STREAM ERROR · INVALID SAMPLE RATE"); return; }
  try {
    streamSession = new StreamingIqSession(rate, { fftSize: 1024, hopSize: 512, blockSize: 256, maxBufferedSamples: 2048, maxFramesPerPush: 4 });
    renderStreamMetrics(streamSession.snapshot());
    $("streamPeak").textContent = "Peak: —";
    setStatus("STREAM RESET · SYNTHETIC SOURCE");
  } catch (error) { setStatus(`STREAM ERROR · ${error.message}`); }
}
function streamTick() {
  try {
    const result = streamSession.step();
    renderStreamMetrics(result);
    const latest = result.frames.at(-1);
    if (latest) {
      draw(latest.spectrum);
      $("streamPeak").textContent = $("peak").textContent;
      $("sampleInfo").textContent = `Live synthetic IQ · ${result.totalAcceptedSamples.toLocaleString()} samples · ${streamSession.sampleRate.toLocaleString()} S/s`;
      $("source").textContent = "SYNTHETIC STREAM";
    }
  } catch (error) { stopStreaming(); setStatus(`STREAM ERROR · ${error.message}`); }
}
$("streamStart").addEventListener("click", () => {
  if (!streamSession) resetStreaming();
  if (!streamSession) return;
  streamSession.start();
  renderStreamMetrics(streamSession.snapshot());
  if (streamTimer === null) streamTimer = setInterval(streamTick, 50);
  setStatus("STREAM RUNNING · SYNTHETIC IQ ONLY");
});
$("streamStop").addEventListener("click", () => {
  stopStreaming();
  setStatus("STREAM STOPPED");
});
$("streamReset").addEventListener("click", resetStreaming);
window.addEventListener("pagehide", stopStreamTimer);
resetStreaming();
