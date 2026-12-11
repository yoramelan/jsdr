const clamp=(x,a,b)=>Math.max(a,Math.min(b,x));
function designLowpass(sampleRate,bandwidthHz,taps){
 if(!Number.isFinite(sampleRate)||sampleRate<=0||!Number.isFinite(bandwidthHz)||bandwidthHz<=0)throw new RangeError("Positive sample rate and bandwidth required");
 if(!Number.isSafeInteger(taps)||taps<9||taps>257||(taps&1)===0)throw new RangeError("FIR taps must be an odd integer from 9 to 257");
 const cutoff=clamp((bandwidthHz*.5+sampleRate*.01)/sampleRate,.005,.45),mid=(taps-1)/2,out=new Float64Array(taps);let sum=0;
 for(let n=0;n<taps;n++){const x=n-mid,v=2*cutoff*(Math.abs(x)<1e-12?1:Math.sin(2*Math.PI*cutoff*x)/(2*Math.PI*cutoff*x));const z=2*n/(taps-1)-1,w=.42-.5*Math.cos(2*Math.PI*n/(taps-1))+.08*Math.cos(4*Math.PI*n/(taps-1));out[n]=v*w;sum+=out[n];}
 for(let n=0;n<taps;n++)out[n]/=sum;return out;
}

/**
 * Stateful single-emission complex mixer and low-pass branch.
 * One instance belongs to one signal track. Its NCO phase and FIR history
 * survive arbitrary input block boundaries; reset is explicit.
 */
export class ComplexEmissionSeparator{
 constructor(sampleRate,{centerOffsetHz=0,bandwidthHz=sampleRate/4,taps=65}={}){
  if(!Number.isFinite(sampleRate)||sampleRate<=0)throw new RangeError("sampleRate must be positive");
  this.sampleRate=sampleRate;this.phase=0;this.totalSamples=0;this.taps=taps;
  this.setCenterOffset(centerOffsetHz);this.setBandwidth(bandwidthHz);
  this.historyI=new Float64Array(taps);this.historyQ=new Float64Array(taps);this.head=0;
 }
 setCenterOffset(hz){if(!Number.isFinite(hz)||Math.abs(hz)>this.sampleRate/2)throw new RangeError("center offset must be within Nyquist");this.centerOffsetHz=hz;this.phaseStep=2*Math.PI*hz/this.sampleRate;return this;}
 setBandwidth(hz){this.bandwidthHz=clamp(hz,this.sampleRate*.01,this.sampleRate*.88);this.coefficients=designLowpass(this.sampleRate,this.bandwidthHz,this.taps);this.delaySamples=(this.taps-1)/2;return this;}
 process(i,q){
  if(!i||!q||i.length!==q.length)throw new RangeError("I/Q arrays must have matching lengths");
  const oi=new Float64Array(i.length),oq=new Float64Array(i.length),h=this.coefficients;
  for(let n=0;n<i.length;n++){
   const c=Math.cos(this.phase),s=Math.sin(this.phase),mi=i[n]*c+q[n]*s,mq=q[n]*c-i[n]*s;
   this.phase+=this.phaseStep;if(this.phase>Math.PI)this.phase-=2*Math.PI;else if(this.phase< -Math.PI)this.phase+=2*Math.PI;
   this.historyI[this.head]=mi;this.historyQ[this.head]=mq;
   let re=0,im=0,at=this.head;
   for(let k=0;k<h.length;k++){re+=h[k]*this.historyI[at];im+=h[k]*this.historyQ[at];if(--at<0)at=h.length-1;}
   this.head=(this.head+1)%h.length;oi[n]=re;oq[n]=im;
  }
  this.totalSamples+=i.length;
  return {i:oi,q:oq,acceptedSamples:i.length,centerOffsetHz:this.centerOffsetHz,bandwidthHz:this.bandwidthHz,phase:this.phase,
   delaySamples:this.delaySamples,totalSamples:this.totalSamples};
 }
 reset(){this.phase=0;this.totalSamples=0;this.head=0;this.historyI.fill(0);this.historyQ.fill(0);}
}

/** Measure the complex gain of a supplied PFB prototype at a residual frequency. */
export function measureChannelizerPrototypeResponse(taps,frequencyHz,sampleRate){
 if(!taps||!taps.length||!Number.isFinite(frequencyHz)||!Number.isFinite(sampleRate)||sampleRate<=0||Math.abs(frequencyHz)>sampleRate/2)throw new RangeError("Valid prototype, frequency and sample rate required");
 let re=0,im=0;for(let n=0;n<taps.length;n++){const p=-2*Math.PI*frequencyHz*n/sampleRate;re+=taps[n]*Math.cos(p);im+=taps[n]*Math.sin(p);}
 const gain=Math.hypot(re,im);return Object.freeze({frequencyHz,gain,gainDb:20*Math.log10(Math.max(gain,1e-15)),phaseRad:Math.atan2(im,re),groupDelaySamples:(taps.length-1)/2});
}
