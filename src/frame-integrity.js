/** Verified frame-check helpers. These functions validate supplied bytes/checksums; they do not decode protocols. */
function asBytes(input){
 if(input instanceof Uint8Array)return input;
 if(input instanceof ArrayBuffer)return new Uint8Array(input);
 if(ArrayBuffer.isView(input))return new Uint8Array(input.buffer,input.byteOffset,input.byteLength);
 throw new TypeError("Frame bytes must be a Uint8Array, ArrayBuffer or typed-array view");
}

/** CRC-16/CCITT-FALSE: poly 0x1021, init 0xFFFF, refin/refout false, xorout 0. */
export function crc16CcittFalse(input){
 const bytes=asBytes(input);let crc=0xFFFF;
 for(const byte of bytes){crc^=byte<<8;for(let bit=0;bit<8;bit++)crc=(crc&0x8000)?((crc<<1)^0x1021):(crc<<1);crc&=0xFFFF;}
 return crc>>>0;
}

/** CRC-32/ISO-HDLC (IEEE): reflected poly 0xEDB88320, init/xorout 0xFFFFFFFF. */
export function crc32Ieee(input){
 const bytes=asBytes(input);let crc=0xFFFFFFFF;
 for(const byte of bytes){crc^=byte;for(let bit=0;bit<8;bit++)crc=(crc&1)?((crc>>>1)^0xEDB88320):(crc>>>1);}
 return (crc^0xFFFFFFFF)>>>0;
}

/** CRC-16/X-25 (AX.25 FCS): reflected poly 0x8408, init/xorout 0xFFFF. */
export function crc16X25(input){
 const bytes=asBytes(input);let crc=0xFFFF;
 for(const byte of bytes){crc^=byte;for(let bit=0;bit<8;bit++)crc=(crc&1)?((crc>>>1)^0x8408):(crc>>>1);}
 return (crc^0xFFFF)>>>0;
}

/**
 * Compare a decoder-supplied frame checksum with bytes actually received.
 * Missing expected CRC remains explicitly unverified; FEC is never inferred.
 */
export function verifyFrameIntegrity(input,{algorithm="crc16-ccitt-false",expectedCrc=null}={}){
 const bytes=asBytes(input);
 const algorithms={"crc16-ccitt-false":crc16CcittFalse,"crc16-x25":crc16X25,"crc32-ieee":crc32Ieee};
 const compute=algorithms[algorithm];if(!compute)throw new RangeError("Unsupported CRC algorithm");
 const computedCrc=compute(bytes);
 if(expectedCrc===null||expectedCrc===undefined)return Object.freeze({state:"unverified",verified:false,algorithm,computedCrc,expectedCrc:null,
  fec:{state:"unsupported",reason:"No forward-error-correction decoder is registered or executed."},reason:"No independently supplied expected CRC was provided."});
 if(!Number.isSafeInteger(expectedCrc)||expectedCrc<0||expectedCrc>0xFFFFFFFF)throw new RangeError("expectedCrc must be an unsigned 32-bit integer");
 const mask=algorithm==="crc16-ccitt-false"||algorithm==="crc16-x25"?0xFFFF:0xFFFFFFFF,expected=(expectedCrc&mask)>>>0;
 const verified=computedCrc===expected;
 return Object.freeze({state:verified?"verified":"failed",verified,algorithm,computedCrc,expectedCrc:expected,
  fec:{state:"unsupported",reason:"CRC validation does not implement FEC; no FEC correction is claimed."},
  reason:verified?"CRC matched the supplied expected checksum.":"CRC did not match the supplied expected checksum."});
}
