import test from "node:test";
import assert from "node:assert/strict";
import { ChannelFrameCollector } from "../src/channel-frames.js";
import { crc16CcittFalse, crc32Ieee } from "../src/frame-integrity.js";
import { PersistentChannelAnalyzer } from "../src/channel-tracker.js";

const payload=new TextEncoder().encode("123456789");
test("per-channel frame collector verifies CRC only from parser-supplied bytes and expected checksum",()=>{
 const collector=new ChannelFrameCollector({maxChannels:8,maxFramesPerChannel:4,maxFrameBytes:64});
 collector.registerParser(2,()=>[{bytes:payload,expectedCrc:crc16CcittFalse(payload),algorithm:"crc16-ccitt-false"}],{id:"test-parser"});
 const reports=collector.push(2,{i:new Float64Array(8),q:new Float64Array(8),sampleRate:1024});
 assert.equal(reports[0].state,"verified");assert.equal(collector.snapshot()[0].verified,1);
 const records=collector.drain(2);assert.equal(records.length,1);assert.deepEqual(records[0].bytes,payload);
});
test("missing parser checksum stays unverified and mismatches fail",()=>{
 const collector=new ChannelFrameCollector();collector.registerParser(1,()=>[
  {bytes:payload},{bytes:payload,expectedCrc:(crc32Ieee(payload)^1)>>>0,algorithm:"crc32-ieee"}]);
 const reports=collector.push(1,{});assert.deepEqual(reports.map(x=>x.state),["unverified","failed"]);
});
test("frame queues and frame byte lengths are bounded per channel",()=>{
 const collector=new ChannelFrameCollector({maxChannels:4,maxFramesPerChannel:2,maxFrameBytes:16});
 collector.registerParser(0,()=>[{bytes:payload,expectedCrc:crc16CcittFalse(payload)}]);
 for(let k=0;k<4;k++)collector.push(0,{});
 const summary=collector.snapshot()[0];assert.equal(summary.queuedFrames,2);assert.equal(summary.received,4);assert.equal(summary.dropped,2);
 collector.unregisterParser(0);assert.equal(collector.push(0,{}).length,0);
 collector.registerParser(0,()=>[{bytes:new Uint8Array(17)}]);assert.throws(()=>collector.push(0,{}),RangeError);
 collector.reset();assert.equal(collector.snapshot()[0].queuedFrames,0);
});

test("persistent analyzer forwards real channel blocks to registered parser and returns CRC reports",()=>{
 const collector=new ChannelFrameCollector({maxChannels:8});
 collector.registerParser(3,({i})=>i.length>=64?[{bytes:payload,expectedCrc:crc16CcittFalse(payload)}]:[]);
 const monitor=new PersistentChannelAnalyzer(8192,{numChannels:8,windowSize:256,analysisHop:64,fftSize:64,timingRecovery:false,frameCollector:collector});
 const i=new Float64Array(64),q=new Float64Array(64);
 const report=monitor.push([{channelIndex:3,sampleRate:1024,i,q}],{inputSamples:512});
 assert.equal(report.frameReports.length,1);assert.equal(report.frameReports[0].state,"verified");
 assert.equal(report.frameIntegrity[0].channelIndex,3);assert.equal(report.frameIntegrity[0].verified,1);
});
test("demodulated-bit parser registration is isolated from raw IQ channel blocks",()=>{
 const collector=new ChannelFrameCollector({maxChannels:4});
 collector.registerParser(2,({bits})=>bits.length?[{bytes:payload,expectedCrc:crc16CcittFalse(payload)}]:[],{id:"bit-parser",inputType:"demodulated-bits"});
 assert.deepEqual(collector.push(2,{i:new Float64Array(64),q:new Float64Array(64)}),[]);
 const reports=collector.pushBits(2,Uint8Array.of(1,0,1));
 assert.equal(reports[0].state,"verified");assert.equal(collector.snapshot()[0].parserInputType,"demodulated-bits");
});

test("persistent analyzer accepts parser bits only through explicit protocol ingress",()=>{
 const collector=new ChannelFrameCollector({maxChannels:8});
 collector.registerParser(4,({bits})=>bits.length?[{bytes:payload,expectedCrc:crc16CcittFalse(payload),metadata:{protocol:"test"}}]:[],{id:"explicit-bit-parser",inputType:"demodulated-bits"});
 const monitor=new PersistentChannelAnalyzer(8192,{numChannels:8,windowSize:256,analysisHop:64,fftSize:64,timingRecovery:false,frameCollector:collector});
 assert.deepEqual(monitor.push([{channelIndex:4,sampleRate:1024,i:new Float64Array(64),q:new Float64Array(64)}]).frameReports,[]);
 const result=monitor.pushProtocolBits(4,Uint8Array.of(1,0,1,1));
 assert.equal(result.frameReports[0].state,"verified");assert.equal(result.frameIntegrity[0].verified,1);
});
