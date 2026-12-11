import test from "node:test";
import assert from "node:assert/strict";
import { crc16CcittFalse, crc32Ieee, verifyFrameIntegrity } from "../src/frame-integrity.js";

const vector=new TextEncoder().encode("123456789");
test("CRC-16/CCITT-FALSE matches the published check vector",()=>{
 assert.equal(crc16CcittFalse(vector),0x29B1);
 assert.equal(verifyFrameIntegrity(vector,{algorithm:"crc16-ccitt-false",expectedCrc:0x29B1}).state,"verified");
 assert.equal(verifyFrameIntegrity(vector,{algorithm:"crc16-ccitt-false",expectedCrc:0x29B0}).state,"failed");
});
test("CRC-32/IEEE matches the standard check vector",()=>{
 assert.equal(crc32Ieee(vector),0xCBF43926);
 assert.equal(verifyFrameIntegrity(vector,{algorithm:"crc32-ieee",expectedCrc:0xCBF43926}).state,"verified");
});
test("missing expected CRC and FEC stay explicitly unverified/unsupported",()=>{
 const report=verifyFrameIntegrity(vector);
 assert.equal(report.state,"unverified");assert.equal(report.verified,false);assert.equal(report.fec.state,"unsupported");
});
test("frame integrity rejects malformed bytes, checksum and algorithm",()=>{
 assert.throws(()=>crc16CcittFalse([1,2,3]),TypeError);
 assert.throws(()=>verifyFrameIntegrity(vector,{expectedCrc:-1}),RangeError);
 assert.throws(()=>verifyFrameIntegrity(vector,{algorithm:"unknown"}),RangeError);
});
