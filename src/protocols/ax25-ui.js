import { crc16X25 } from "../frame-integrity.js";

/**
 * Streaming AX.25 UI deframer for demodulated, NRZI-decoded HDLC bits.
 * Input bits are in transmission order, LSB-first for octets. RF demodulation,
 * clock recovery and NRZI decoding are deliberately outside this parser.
 *
 * Implements flag delimiting, zero-bit destuffing, octet alignment, 2..10
 * address subfields, UI control/PID extraction and the AX.25 X.25 FCS field.
 */
export class Ax25UiFrameParser{
 constructor({maxFrameBytes=2048,maxFramesPerPush=16,fcsBitOrder="msb-first"}={}){
  if(!Number.isSafeInteger(maxFrameBytes)||maxFrameBytes<18||!Number.isSafeInteger(maxFramesPerPush)||maxFramesPerPush<1||!["msb-first","lsb-first"].includes(fcsBitOrder))throw new RangeError("Invalid AX.25 parser bounds or FCS bit order");
  this.maxFrameBytes=maxFrameBytes;this.maxFrameBits=(maxFrameBytes+2)*10+16;this.maxFramesPerPush=maxFramesPerPush;this.fcsBitOrder=fcsBitOrder;
  this.inFrame=false;this.dropping=false;this.bits=[];this.shift=0;this.shiftCount=0;
  this.frames=0;this.invalid=0;this.overflows=0;
 }
 _decode(bits){
  const destuffed=[];let ones=0;
  for(const bit of bits){
   if(bit===1){ones++;if(ones>5)return null;destuffed.push(1);}
   else if(ones===5){ones=0;}
   else{destuffed.push(0);ones=0;}
  }
  if(destuffed.length<16||(destuffed.length-16)%8!==0)return null;
  const bodyBits=destuffed.slice(0,-16),fcsBits=destuffed.slice(-16),body=new Uint8Array(bodyBits.length/8);
  for(let n=0;n<bodyBits.length;n++)if(bodyBits[n])body[n>>3]|=1<<(n&7);
  if(body.length<16||body.length>this.maxFrameBytes)return null;
  let expectedCrc=0;if(this.fcsBitOrder==="msb-first"){for(const bit of fcsBits)expectedCrc=(expectedCrc<<1)|bit;}else{for(let n=0;n<16;n++)if(fcsBits[n])expectedCrc|=1<<n;}
  const addresses=[];let offset=0,terminated=false;
  for(let count=0;count<10&&offset+7<=body.length;count++){
   const field=body.subarray(offset,offset+7),ssid=field[6],call=String.fromCharCode(...Array.from(field.subarray(0,6),v=>v>>1)).trim();
   if(!/^[A-Z0-9 ]{1,6}$/.test(call))return null;
   addresses.push({callsign:call,ssid:(ssid>>1)&15,repeated:Boolean(ssid&0x80)});offset+=7;
   if(ssid&1){terminated=true;break;}
  }
  if(!terminated||addresses.length<2||offset+2>body.length)return null;
  const control=body[offset++],pid=body[offset++];
  if((control&0xEF)!==0x03)return null;
  const frameBody=body.slice();
  return {bytes:frameBody,expectedCrc,algorithm:"crc16-x25",
   metadata:{protocol:"AX.25",version:"2.2",frameType:"UI",destination:addresses[0],source:addresses[1],digipeaters:addresses.slice(2),control,pid,information:body.slice(offset),fcsBitOrder:this.fcsBitOrder}};
 }
 push(input){
  const bits=input?.bits??input;
  if(!bits||typeof bits.length!=="number")throw new TypeError("AX.25 parser requires a bit array");
  const reports=[];
  for(let n=0;n<bits.length;n++){
   const bit=Number(bits[n]);if(bit!==0&&bit!==1)throw new RangeError("AX.25 input must contain only zero/one bits");
   this.shift=((this.shift<<1)|bit)&255;this.shiftCount=Math.min(8,this.shiftCount+1);
   if(this.inFrame&&!this.dropping){this.bits.push(bit);if(this.bits.length>this.maxFrameBits){this.bits.length=0;this.dropping=true;this.overflows++;}}
   if(this.shiftCount===8&&this.shift===0x7E){
    if(this.inFrame&&!this.dropping&&this.bits.length>=8){
     const payload=this.bits.slice(0,-8),frame=this._decode(payload);
     if(frame){if(reports.length<this.maxFramesPerPush){reports.push(frame);this.frames++;}else this.overflows++;}
     else if(payload.length)this.invalid++;
    }
    this.inFrame=true;this.dropping=false;this.bits.length=0;
   }
  }
  return reports;
 }
 reset(){this.inFrame=false;this.dropping=false;this.bits.length=0;this.shift=0;this.shiftCount=0;this.frames=0;this.invalid=0;this.overflows=0;}
 snapshot(){return {inFrame:this.inFrame,bufferedBits:this.bits.length,droppedFrames:this.overflows,invalidFrames:this.invalid,frames:this.frames,maxFrameBits:this.maxFrameBits};}
}
