import test from "node:test";
import assert from "node:assert/strict";
import { ChannelFrameCollector } from "../src/channel-frames.js";
import { crc16CcittFalse, crc32Ieee } from "../src/frame-integrity.js";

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
