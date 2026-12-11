import { spectrum } from "./dsp.js";
import { StreamingIqSession } from "./streaming.js";
import { BrowserAudioInputBridge, IqFileBlockSource, StreamingInputPipeline } from "./browser-input.js";
import { parseIqBinary, parseIqText, readIqFile } from "./iq.js";
import { PluginManager } from "./plugins.js";
import { createSyntheticAdapter, ReceiverManager } from "./receiver.js";
import { createSignal } from "./signal-model.js";
import { analyzeSignal, detectSpectrum } from "./uase.js";
import { analyzeChannelizedCapture, PolyphaseChannelizer, selectChannelCandidates } from "./channelizer.js";
import { PersistentChannelAnalyzer } from "./channel-tracker.js";
import { ChannelFrameCollector } from "./channel-frames.js";
import { runMovingSignalBlocks } from "./tracking-lab.js";
import { Ax25UiFrameParser } from "./protocols/ax25-ui.js";
import { createDefaultDecoderRegistry } from "./builtin-decoders.js";

const $ = id => document.getElementById(id);
const state = { iq: null, source: "NO SOURCE" };
let importedIq = null;
let liveChannelizer = null;
let liveChannelAnalyzer = null;
let liveChannelizedSamples = 0;
let liveFrameCollector = null;
let liveSeparatedBlocks = 0;
const ax25Parsers = new Map();
function installAx25Parsers(collector){for(const [channel,parser] of ax25Parsers)collector.registerParser(channel,({bits})=>parser.push(bits),{id:"ax25-ui-v2.2",inputType:"demodulated-bits"});}
const plugins = new PluginManager();
const receivers = new ReceiverManager();
const decoderRegistry = createDefaultDecoderRegistry();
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
  try{const sampleRate=Number($("sampleRate").value);const iq=await readIqFile(file,{sampleRate,format:$("format").value});showIq(iq,"USER FILE");importedIq=iq;setStatus("FILE IMPORTED · LOCAL ANALYSIS");}
  catch(error){setStatus(`IMPORT ERROR · ${error.message}`);}
});

$("inspectSignal").addEventListener("click", async () => {
  if (!state.iq) { $("signalAssessment").textContent = "No IQ samples loaded."; return; }
  try {
    const signal = createSignal({ ...state.iq, source: state.source });
    const analysis = analyzeSignal(signal, { registry: decoderRegistry, fftSize: Math.min(1024, 2 ** Math.floor(Math.log2(signal.i.length))) });
    const assessment = analysis.modulation;
    const top = assessment.candidates.slice(0, 4).map(x => `${x.modulation} ${(x.confidence * 100).toFixed(0)}%`).join(" · ");
    const emissions = analysis.detection.signals.map(x => `${(x.centerOffsetHz / 1000).toFixed(2)} kHz / ${(x.bandwidthHz / 1000).toFixed(2)} kHz / SNR ${x.snrDb.toFixed(1)} dB`).join(" | ");
    $("signalAssessment").textContent = `Emissions: ${analysis.detection.signalCount} · Noise floor ${analysis.detection.noiseFloorDb.toFixed(1)} dB · Modulation: ${assessment.modulation} (${(assessment.confidence * 100).toFixed(0)}%) · Carrier offset ${analysis.carrier.offsetHz.toFixed(1)} Hz · Symbol-rate candidate ${analysis.timing.symbolRateHz ?? "unknown"} Hz · ${analysis.synchronization.carrierLocked ? "carrier coherent" : "carrier not locked"}${emissions ? ` · ${emissions}` : ""}${top ? ` · Candidates: ${top}` : ""}`;
    const capabilities = decoderRegistry.discover();
    $("decoderCapabilities").textContent = `Installed decoders: ${capabilities.map(x => `${x.name} [${x.modulation}]`).join(" · ")}`;
    if (analysis.decoder.state !== "candidate") {
      $("decoderOutput").textContent = `UNSUPPORTED / NOT SELECTED · ${analysis.decoder.reason}. No protocol decode is claimed.`;
      return;
    }
    const match = capabilities.find(x => x.id === analysis.decoder.id);
    const result = await decoderRegistry.decode(match.id, signal);
    const length = result.audio?.length ?? result.bits?.length ?? 0;
    $("decoderOutput").textContent = `${result.state.toUpperCase()} · ${match.name} · ${length.toLocaleString()} output values · confidence ${result.confidence ?? "n/a"} · ${result.method ?? result.reason ?? ""}`;
  } catch (error) {
    $("decoderOutput").textContent = `CORRUPT / INVALID INPUT · ${error.message}`;
  }
});


$("channelizeSignal").addEventListener("click", () => {
  if (!state.iq) { $("batchChannelizerOutput").textContent = "Load complex IQ before channelization."; return; }
  try {
    const input=createSignal({...state.iq,source:state.source});
    const result=analyzeChannelizedCapture(input,{numChannels:8,tapsPerPhase:16,registry:decoderRegistry,fftSize:256});
    if(result.state==="no-emissions"){ $("batchChannelizerOutput").textContent="No emission passed the detector; no channel was selected."; return; }
    $("batchChannelizerOutput").textContent=result.channels.map(ch=>{
      const decoder=ch.decoder.state==="candidate"?`candidate ${ch.decoder.id} (${(ch.decoder.confidence*100).toFixed(0)}%)`:ch.decoder.reason;
      return `CH ${ch.channelIndex} · center ${(ch.centerOffsetHz/1000).toFixed(3)} kHz · residual/correction ${ch.frequencyCorrectionHz.toFixed(2)} Hz · ${ch.outputSampleRate.toFixed(1)} S/s · ${ch.sampleCount} samples · carrier coherence ${ch.carrierCoherence.toFixed(3)} · modulation ${ch.modulation.modulation} (${(ch.modulation.confidence*100).toFixed(0)}%) · decoder ${decoder}`;
    }).join("\n")+ "\n\nChannel separation and decoder selection are not proof of recovered protocol data.";
  } catch(error) { $("batchChannelizerOutput").textContent=`CHANNELIZER ERROR · ${error.message}`; }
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
let audioBridge = null;
let fileSource = null;
let activePipeline = null;
let activeKind = "synthetic";
let fileSampleRate = 0;
function renderStreamMetrics(snapshot) {
  $("streamState").textContent = snapshot.running ? `RUNNING · ${activeKind.toUpperCase()}` : "STOPPED";
  $("streamBuffer").textContent = `${snapshot.bufferedSamples} / ${snapshot.bufferCapacity} samples`;
  $("streamAccepted").textContent = snapshot.totalAcceptedSamples !== undefined ? snapshot.totalAcceptedSamples.toLocaleString() : snapshot.acceptedSamples.toLocaleString();
  $("streamFrames").textContent = snapshot.framesEmitted.toLocaleString();
  $("streamBackpressure").textContent = snapshot.backpressureEvents?.toLocaleString() ?? "0";
  $("streamBlocks").textContent = (snapshot.blocksGenerated ?? snapshot.blocksReceived).toLocaleString();
  $("streamKind").textContent = snapshot.mode === "audio-baseband" ? "REAL AUDIO · Q=0" : activeKind === "synthetic" ? "SYNTHETIC IQ" : "COMPLEX IQ";
  $("streamLatency").textContent = snapshot.processingLatencyMs !== undefined ? `${snapshot.processingLatencyMs.toFixed(2)} ms · ${snapshot.processingMode ?? "DSP"}` : "—";
  $("streamDropped").textContent = (snapshot.droppedSamples ?? 0).toLocaleString();
  $("streamQueue").textContent = snapshot.pendingBlocks !== undefined ? `${snapshot.pendingBlocks} / ${snapshot.maxPendingBlocks}` : "—";
}
function stopStreamTimer() { if (streamTimer !== null) clearInterval(streamTimer); streamTimer = null; }
async function stopStreaming() {
  stopStreamTimer();
  const bridge = audioBridge;
  if (bridge) { audioBridge = null; await bridge.stop(); }
  if (streamSession) streamSession.stop();
  if (activePipeline && activePipeline !== bridge) activePipeline.stop();
  if (activePipeline?.snapshot) renderStreamMetrics(activePipeline.snapshot());
  else if (bridge) renderStreamMetrics(bridge.snapshot());
  else if (streamSession) renderStreamMetrics(streamSession.snapshot());
  activePipeline = null;
}
function feedLiveChannelizer(i,q,sampleRate) {
  if(!liveChannelizer||liveChannelizer.sampleRate!==sampleRate){
    liveChannelizer=new PolyphaseChannelizer(sampleRate,{numChannels:8,tapsPerPhase:20,maxFramesPerPush:128});
    liveFrameCollector=new ChannelFrameCollector({maxChannels:8,maxFramesPerChannel:32,maxFrameBytes:4096});
    installAx25Parsers(liveFrameCollector);
    liveChannelAnalyzer=new PersistentChannelAnalyzer(sampleRate,{numChannels:8,windowSize:4096,analysisHop:256,fftSize:256,historyLength:24,registry:decoderRegistry,frameCollector:liveFrameCollector});
    liveChannelizedSamples=0;liveSeparatedBlocks=0;
  }
  let offset=0;
  while(offset<i.length){
    const result=liveChannelizer.push(i.subarray(offset),q.subarray(offset));
    offset+=result.acceptedSamples;
    liveChannelizedSamples+=result.channels.reduce((sum,ch)=>sum+ch.i.length,0);
    const analysisResult=liveChannelAnalyzer.push(result.channels,{inputSamples:result.acceptedSamples});
    liveSeparatedBlocks+=analysisResult.separatedStreams.length;
    renderLiveChannelTracking();
    if(!result.acceptedSamples)throw new Error("Live channelizer backpressure made no progress");
  }
}
function renderLiveChannelTracking(){
  if(!liveChannelAnalyzer)return;
  const tracks=liveChannelAnalyzer.trackSnapshot();
  const active=tracks.filter(t=>t.state!=="lost"&&t.state!=="merged");
  const rows=active.map(t=>`#${t.id} · CH ${t.channelIndex} · ${Number.isFinite(t.absoluteCenterOffsetHz)?t.absoluteCenterOffsetHz.toFixed(1)+" Hz":"RF —"} · ${t.state} · ${(t.confidence*100).toFixed(0)}% [${t.confidenceHistory.map(v=>Math.round(v*100)).join("/")}] · ${Number.isFinite(t.snrDb)?t.snrDb.toFixed(1)+" dB":"SNR —"} · ${t.modulation?.modulation??"modulation pending"} · ${t.separation.state} ${t.separation.samples} samples · ${t.synchronization.state}`);
  const lost=tracks.filter(t=>t.state==="lost").length,merged=tracks.filter(t=>t.state==="merged").length;
  const handoffs=liveChannelAnalyzer.handoffEvents.filter(x=>x.reason==="automatic").length;
  const frames=liveChannelAnalyzer.frameCollector?.snapshot?.()??[];
  const frameSummary=frames.length?frames.map(x=>`CH${x.channelIndex}: ${x.verified} verified / ${x.failed} failed / ${x.unverified} unverified`).join(" · "):"No protocol parser registered; no frames or CRCs claimed.";
  $("channelizerOutput").textContent=`LIVE CHANNEL TRACKING · ${tracks.length} track(s) · ${active.length} active/reacquiring · ${lost} lost · ${merged} merged · ${handoffs} automatic handoff(s) · ${liveChannelizedSamples.toLocaleString()} channel samples · ${liveSeparatedBlocks} separated branch blocks · bounded IQ ${liveChannelAnalyzer.snapshot().reduce((n,ch)=>n+ch.bufferedSamples,0).toLocaleString()}/${8*4096} samples\n${rows.length?rows.join("\n"):"No channel has met UASE detection thresholds."}\nFRAME INTEGRITY · ${frameSummary}\nDecoder status is a registry capability only; no protocol decode or FEC is asserted.`;
}
function drawFrames(frames, kind, sampleRate) {
  const latest = frames.at(-1);
  if (!latest) return;
  draw(latest.spectrum);
  const live = detectSpectrum(latest.spectrum, { thresholdDb: 8, minSnrDb: 6 });
  if(liveChannelAnalyzer){renderLiveChannelTracking();const active=liveChannelAnalyzer.trackSnapshot().filter(t=>t.state!=="lost");$("signalAssessment").textContent = `LIVE UASE · ${live.signals.length} wideband candidate(s) · ${active.length} tracked channel signal(s) · ${live.noiseFloorDb.toFixed(1)} dB noise floor`;}
  else $("signalAssessment").textContent = `LIVE SPECTRUM · ${live.signals.length} detected emission(s) · noise floor ${live.noiseFloorDb.toFixed(1)} dB · spectral screening only (IQ required for cyclic analysis and modulation classification)`;
  $("streamPeak").textContent = $("peak").textContent;
  $("sampleInfo").textContent = `${kind} · ${latest.startSample.toLocaleString()} frame start · ${sampleRate.toLocaleString()} samples/s`;
  $("source").textContent = kind;
}
function resetStreaming() {
  void stopStreaming();
  streamSession = null; fileSource = null; activePipeline = null; liveChannelizer = null; liveChannelAnalyzer = null; liveFrameCollector = null; liveChannelizedSamples = 0;
  $("streamState").textContent = "STOPPED";
  $("streamBuffer").textContent = "0 / 0 samples";
  $("streamAccepted").textContent = $("streamFrames").textContent = $("streamBackpressure").textContent = $("streamBlocks").textContent = "0";
  $("streamKind").textContent = "—";
  $("streamPeak").textContent = "Peak: —";
  setStatus("STREAM RESET");
}
async function startSelectedStream() {
  await stopStreaming();
  liveChannelizer=null; liveChannelAnalyzer=null; liveFrameCollector=null; liveChannelizedSamples=0;
  const selected = $("inputSource").value;
  try {
    activeKind = selected;
    if (selected === "microphone") {
      audioBridge = new BrowserAudioInputBridge();
      const info = await audioBridge.start({
        onFrames: (frames, metrics) => { renderStreamMetrics(metrics); drawFrames(frames, "LIVE AUDIO · NOT RF IQ", metrics.sampleRate); },
        onError: error => setStatus(`AUDIO INPUT ERROR · ${error.message}`),
        onOverflow: metrics => { renderStreamMetrics(metrics); setStatus(`AUDIO OVERRUN · ${metrics.totalDroppedSamples.toLocaleString()} SAMPLES LOST · REDUCE LOAD OR STOP`); }
      });
      activePipeline = audioBridge;
      renderStreamMetrics(audioBridge.snapshot());
      setStatus(`MICROPHONE ACTIVE · AUDIO BASEBAND · ${info.sampleRate} S/s`);
      return;
    }
    if (selected === "iq-file") {
      if (!importedIq) throw new Error("Import a valid IQ file before selecting IQ-file streaming");
      fileSource = new IqFileBlockSource(importedIq, { blockSize: 4096 });
      activePipeline = new StreamingInputPipeline(importedIq.sampleRate, { mode: "complex-iq", fftSize: 1024, hopSize: 512, maxBufferedSamples: 8192, maxFramesPerPush: 16 });
      activePipeline.start();
      fileSampleRate = importedIq.sampleRate;
      streamTimer = setInterval(() => {
        try {
          const block = fileSource.nextBlock();
          if (!block) { void stopStreaming(); setStatus("IQ FILE STREAM COMPLETE"); return; }
          feedLiveChannelizer(block.i,block.q,fileSampleRate);
          const result = activePipeline.push(block.i, block.q);
          renderStreamMetrics(result);
          drawFrames(result.frames, "USER IQ FILE", fileSampleRate);
          if (fileSource.done) { void stopStreaming(); setStatus("IQ FILE STREAM COMPLETE"); }
        } catch (error) { void stopStreaming(); setStatus(`IQ STREAM ERROR · ${error.message}`); }
      }, 20);
      renderStreamMetrics(activePipeline.snapshot());
      setStatus("IQ FILE STREAM RUNNING");
      return;
    }
    const rate = Number($("sampleRate").value);
    if (!Number.isFinite(rate) || rate <= 0) throw new Error("Sample rate must be positive");
    streamSession = new StreamingIqSession(rate, { fftSize: 1024, hopSize: 512, blockSize: 256, maxBufferedSamples: 2048, maxFramesPerPush: 4 });
    streamSession.start();
    streamTimer = setInterval(() => {
      try {
        const result = streamSession.step();
        feedLiveChannelizer(result.block.i,result.block.q,rate);
        renderStreamMetrics(result);
        drawFrames(result.frames, "SYNTHETIC IQ STREAM", rate);
      } catch (error) { void stopStreaming(); setStatus(`STREAM ERROR · ${error.message}`); }
    }, 50);
    renderStreamMetrics(streamSession.snapshot());
    setStatus("SYNTHETIC IQ STREAM RUNNING");
  } catch (error) {
    await stopStreaming();
    setStatus(`INPUT ERROR · ${error.message}`);
  }
}
$("runTrackingLab").addEventListener("click",()=>{
 try{
  const fs=8192,bank=new PolyphaseChannelizer(fs,{numChannels:8,tapsPerPhase:20,maxFramesPerPush:64});
  const collector=new ChannelFrameCollector({maxChannels:8,maxFramesPerChannel:16,maxFrameBytes:4096});
  const monitor=new PersistentChannelAnalyzer(fs,{numChannels:8,windowSize:512,analysisHop:64,fftSize:128,historyLength:16,
   lossAfter:3,reacquireAfter:2,handoffAfter:2,handoffMarginDb:1.5,classificationThreshold:.4,timingRecovery:false,registry:decoderRegistry,frameCollector:collector});
  monitor.configureTiming(1,128);
  const result=runMovingSignalBlocks({channelizer:bank,analyzer:monitor,sampleCount:32768,blockSizes:[1,19,257,1021,73,509],
   signal:{startFrequencyHz:1280,sweepHzPerSecond:180,amplitude:.85,noiseRms:.001,seed:77,
    fadeStartSample:9000,fadeEndSample:12000,minimumFade:.35,dropoutIntervals:[[22000,24500]],
    interferer:{frequencyHz:3072,amplitude:.16,phase:.4}}});
  const events=result.handoffs.filter(x=>x.reason==="automatic");
  const rows=events.map(x=>`#${x.trackId} · CH ${x.fromChannel} → CH ${x.toChannel} · ${x.absoluteCenterOffsetHz.toFixed(1)} Hz · ${x.sampleIndex} samples · phase error ${x.phaseContinuityErrorRad.toExponential(2)} rad · timing ${x.timingRetained?"retained":"not configured"}`);
  const active=result.tracks.filter(x=>x.state!=="lost");
  $("trackingLabOutput").textContent=`DETERMINISTIC MOVING-SIGNAL LAB · ${result.sampleCount.toLocaleString()} RF samples · ${result.channelSamples.toLocaleString()} channel samples\n${events.length} automatic handoff(s) · ${result.tracks.length} stable track(s) · ${active.length} active/reacquired\n${rows.length?rows.join("\n"):"No automatic handoff met the configured confidence and hysteresis thresholds."}\nFrame parser registrations: ${collector.snapshot().length}. No protocol parser is bundled; no CRC or FEC success is inferred.`;
 }catch(error){$("trackingLabOutput").textContent=`TRACKING LAB ERROR · ${error.message}`;}
});
$("registerAx25Parser").addEventListener("click",()=>{
 try{
  const channel=Number($("ax25Channel").value),parser=new Ax25UiFrameParser({maxFrameBytes:2048,maxFramesPerPush:16});
  ax25Parsers.set(channel,parser);
  if(!liveFrameCollector)liveFrameCollector=new ChannelFrameCollector({maxChannels:8,maxFramesPerChannel:32,maxFrameBytes:4096});
  liveFrameCollector.registerParser(channel,({bits})=>parser.push(bits),{id:"ax25-ui-v2.2",inputType:"demodulated-bits"});
  if(liveChannelAnalyzer)liveChannelAnalyzer.frameCollector=liveFrameCollector;
  $("ax25Output").textContent=`AX.25 UI parser registered on channel ${channel}. Awaiting actual demodulated, NRZI-decoded HDLC bits.`;
 }catch(error){$("ax25Output").textContent=`PARSER REGISTRATION ERROR · ${error.message}`;}
});
$("parseAx25Bits").addEventListener("click",()=>{
 try{
  const channel=Number($("ax25Channel").value),raw=$("ax25Bits").value;
  if(!ax25Parsers.has(channel))throw new Error("Register the AX.25 UI parser for this channel first");
  if(!/^[01\s,]*$/.test(raw))throw new Error("Input must contain only 0/1 bits and whitespace or commas");
  const bits=Uint8Array.from(raw.replace(/[\s,]/g,""),v=>Number(v));
  const result=liveChannelAnalyzer?liveChannelAnalyzer.pushProtocolBits(channel,bits):{frameReports:liveFrameCollector.pushBits(channel,bits)};
  const records=liveFrameCollector.drain(channel);
  const rows=records.map(record=>{const meta=record.metadata??{},payload=meta.information?new TextDecoder().decode(meta.information):"";return `#${record.sequence} ${record.integrity.state.toUpperCase()} · ${meta.source?.callsign??"?"} → ${meta.destination?.callsign??"?"} · PID 0x${(meta.pid??0).toString(16)} · ${payload}`;});
  $("ax25Output").textContent=`AX.25 UI · ${bits.length} input bits · ${result.frameReports.length} frame(s) · ${rows.length?rows.join("\n"):"No complete valid UI frame in this input block."}\nFCS uses CRC-16/X-25 (AX.25 v2.2 MSB-first). CRC failure is reported, never corrected; FEC is unsupported.`;
 }catch(error){$("ax25Output").textContent=`AX.25 PARSE ERROR · ${error.message}`;}
});
$("streamStart").addEventListener("click", () => { void startSelectedStream(); });
$("streamStop").addEventListener("click", () => { void stopStreaming(); setStatus("INPUT STOPPED"); });
$("streamReset").addEventListener("click", resetStreaming);
$("inputSource").addEventListener("change", resetStreaming);
window.addEventListener("pagehide", () => { stopStreamTimer(); if (audioBridge) void audioBridge.stop(); });
resetStreaming();
