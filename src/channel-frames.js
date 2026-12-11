import { verifyFrameIntegrity } from "./frame-integrity.js";

/**
 * Per-channel bounded frame sink. A registered protocol parser must return
 * actual frame bytes and, to verify integrity, an independently extracted CRC.
 * This class does not parse IQ or infer protocol framing itself.
 */
export class ChannelFrameCollector{
 constructor({maxChannels=64,maxFramesPerChannel=32,maxFrameBytes=4096}={}){
  if(!Number.isSafeInteger(maxChannels)||maxChannels<1||!Number.isSafeInteger(maxFramesPerChannel)||maxFramesPerChannel<1||!Number.isSafeInteger(maxFrameBytes)||maxFrameBytes<1)throw new RangeError("Invalid frame collector bounds");
  this.maxChannels=maxChannels;this.maxFramesPerChannel=maxFramesPerChannel;this.maxFrameBytes=maxFrameBytes;
  this.parsers=new Map();this.queues=new Map();this.counters=new Map();this.nextSequence=1;
 }
 registerParser(channelIndex,parser,{id="registered-parser",inputType="channel-block"}={}){
  if(!Number.isSafeInteger(channelIndex)||channelIndex<0||channelIndex>=this.maxChannels)throw new RangeError("Channel index outside frame collector");
  if(typeof parser!=="function")throw new TypeError("Frame parser must be a function");
  if(typeof id!=="string"||!id.trim())throw new TypeError("Parser id must be non-empty");
  if(!["channel-block","demodulated-bits"].includes(inputType))throw new RangeError("Unsupported parser input type");
  this.parsers.set(channelIndex,{parser,id,inputType});return {channelIndex,id,inputType};
 }
 unregisterParser(channelIndex){return this.parsers.delete(channelIndex);}
 _counter(channelIndex){if(!this.counters.has(channelIndex))this.counters.set(channelIndex,{received:0,verified:0,failed:0,unverified:0,dropped:0});return this.counters.get(channelIndex);}
 push(channelIndex,channelBlock){return this._push(channelIndex,channelBlock,"channel-block");}
 pushBits(channelIndex,bits){if(!bits||typeof bits.length!=="number")throw new TypeError("Demodulated bit input must be an array");return this._push(channelIndex,{bits},"demodulated-bits");}
 _push(channelIndex,channelBlock,inputType){
  const registration=this.parsers.get(channelIndex);if(!registration||registration.inputType!==inputType)return [];
  const parsed=registration.parser({channelIndex,...channelBlock});
  if(parsed===null||parsed===undefined)return [];
  const frames=Array.isArray(parsed)?parsed:[parsed],queue=this.queues.get(channelIndex)??[],counter=this._counter(channelIndex),reports=[];
  if(frames.length>this.maxFramesPerChannel)counter.dropped+=frames.length-this.maxFramesPerChannel;
  for(const frame of frames.slice(-this.maxFramesPerChannel)){
   if(!frame||!(frame.bytes instanceof Uint8Array||frame.bytes instanceof ArrayBuffer||ArrayBuffer.isView(frame.bytes)))throw new TypeError("Parser frames must provide byte data");
   const bytes=frame.bytes instanceof Uint8Array?frame.bytes.slice():frame.bytes instanceof ArrayBuffer?new Uint8Array(frame.bytes.slice(0)):new Uint8Array(frame.bytes.buffer.slice(frame.bytes.byteOffset,frame.bytes.byteOffset+frame.bytes.byteLength));
   if(bytes.byteLength>this.maxFrameBytes)throw new RangeError("Parsed frame exceeds maxFrameBytes");
   const algorithm=frame.algorithm??"crc16-ccitt-false";
   const integrity=verifyFrameIntegrity(bytes,{algorithm,expectedCrc:frame.expectedCrc??null});
   const record=Object.freeze({sequence:this.nextSequence++,channelIndex,parserId:registration.id,bytes,metadata:frame.metadata??null,integrity});
   if(queue.length>=this.maxFramesPerChannel){queue.shift();counter.dropped++;}
   queue.push(record);counter.received++;
   if(integrity.state==="verified")counter.verified++;else if(integrity.state==="failed")counter.failed++;else counter.unverified++;
   reports.push({sequence:record.sequence,channelIndex,state:integrity.state,algorithm,computedCrc:integrity.computedCrc,expectedCrc:integrity.expectedCrc});
  }
  this.queues.set(channelIndex,queue);return reports;
 }
 drain(channelIndex){const queue=this.queues.get(channelIndex)??[];this.queues.set(channelIndex,[]);return queue.slice();}
 snapshot(){return Array.from({length:this.maxChannels},(_,channelIndex)=>{const c=this._counter(channelIndex);return {channelIndex,parserRegistered:this.parsers.has(channelIndex),parserId:this.parsers.get(channelIndex)?.id??null,parserInputType:this.parsers.get(channelIndex)?.inputType??null,
  queuedFrames:(this.queues.get(channelIndex)??[]).length,received:c.received,verified:c.verified,failed:c.failed,unverified:c.unverified,dropped:c.dropped};}).filter(x=>x.parserRegistered||x.received||x.queuedFrames);}
 reset(){this.queues.clear();this.counters.clear();this.nextSequence=1;}
}
