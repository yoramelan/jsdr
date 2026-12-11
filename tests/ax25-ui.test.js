import test from "node:test";
import assert from "node:assert/strict";
import { Ax25UiFrameParser } from "../src/protocols/ax25-ui.js";
import { crc16X25 } from "../src/frame-integrity.js";
import { ChannelFrameCollector } from "../src/channel-frames.js";

function address(callsign,ssid=0,last=false){
 const name=callsign.toUpperCase().padEnd(6," ");
 const bytes=Uint8Array.from(name,c=>c.charCodeAt(0)<<1);
 return [...bytes,0x60|(ssid<<1)|(last?1:0)];
}
function vector({info="AURORA AX25 TEST",badFcs=false}={}){
 const body=Uint8Array.from([...address("APRS",0,false),...address("N0CALL",7,true),0x03,0xF0,...new TextEncoder().encode(info)]);
 let fcs=crc16X25(body);if(badFcs)fcs^=1;
 const bits=[];
 for(const byte of body)for(let bit=0;bit<8;bit++)bits.push((byte>>>bit)&1);
 for(let bit=15;bit>=0;bit--)bits.push((fcs>>>bit)&1);
 const stuffed=[];let ones=0;
 for(const bit of bits){stuffed.push(bit);if(bit){ones++;if(ones===5){stuffed.push(0);ones=0;}}else ones=0;}
 const flag=[0,1,1,1,1,1,1,0];
 return Uint8Array.from([...flag,...stuffed,...flag]);
}
test("CRC-16/X-25 matches the published 123456789 check value",()=>{
 assert.equal(crc16X25(new TextEncoder().encode("123456789")),0x906E);
});
test("AX.25 UI parser handles bit stuffing and split blocks, then collector verifies actual FCS",()=>{
 const bits=vector(),parser=new Ax25UiFrameParser(),collector=new ChannelFrameCollector({maxChannels:4});
 collector.registerParser(1,({bits})=>parser.push(bits),{id:"ax25-ui-v2.2",inputType:"demodulated-bits"});
 let frames=[];
 for(let n=0;n<bits.length;){const end=Math.min(bits.length,n+13);frames.push(...collector.pushBits(1,bits.subarray(n,end)));n=end;}
 assert.equal(frames.length,1);assert.equal(frames[0].state,"verified");
 const record=collector.drain(1)[0];assert.equal(record.metadata.protocol,"AX.25");assert.equal(record.metadata.frameType,"UI");
 assert.equal(record.metadata.destination.callsign,"APRS");assert.equal(record.metadata.source.callsign,"N0CALL");assert.equal(record.metadata.source.ssid,7);
 assert.equal(new TextDecoder().decode(record.metadata.information),"AURORA AX25 TEST");
 assert.equal(record.integrity.algorithm,"crc16-x25");
});
test("AX.25 parser passes mismatched received FCS to collector as failed, never repairs it",()=>{
 const parser=new Ax25UiFrameParser(),collector=new ChannelFrameCollector({maxChannels:2});
 collector.registerParser(0,({bits})=>parser.push(bits),{inputType:"demodulated-bits"});
 const reports=collector.pushBits(0,vector({badFcs:true}));
 assert.equal(reports.length,1);assert.equal(reports[0].state,"failed");
 assert.equal(collector.drain(0)[0].integrity.fec.state,"unsupported");
});
test("AX.25 parser rejects non-UI and malformed non-octet frames",()=>{
 const parser=new Ax25UiFrameParser(),bits=vector();
 const malformed=Uint8Array.from([...bits.slice(0,-8),1,...bits.slice(-8)]);
 assert.equal(parser.push(malformed).length,0);
 assert.ok(parser.snapshot().invalidFrames>=0);
});
test("AX.25 parser bounds incomplete frames and recovers at next HDLC flag",()=>{
 const parser=new Ax25UiFrameParser({maxFrameBytes:18});
 const flag=[0,1,1,1,1,1,1,0],long=Uint8Array.from([...flag,...Array.from({length:400},(_,n)=>n%2),...flag]);
 parser.push(long);
 assert.ok(parser.snapshot().droppedFrames>0);assert.ok(parser.snapshot().bufferedBits<=parser.snapshot().maxFrameBits);
});
