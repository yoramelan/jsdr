import { DecoderRegistry, DECODER_API_VERSION } from "./decoder-registry.js";
import { demodulateAM, demodulateFM, demodulateSSB, demodulateCW, demodulate2FSK, demodulatePSK, demodulateOFDMSymbol } from "./demodulators.js";

const decoder = (id, name, modulation, decode, capabilities) => ({
  id, name, version: "1.0.0", apiVersion: DECODER_API_VERSION, modulation, decode, capabilities
});

export function createDefaultDecoderRegistry() {
  const registry = new DecoderRegistry();
  registry.register(decoder("am-envelope", "AM envelope detector", "AM", demodulateAM, ["analog-audio", "envelope"]));
  registry.register(decoder("fm-quadrature", "FM quadrature discriminator", "FM", demodulateFM, ["analog-audio", "frequency-discriminator"]));
  registry.register(decoder("ssb-product", "SSB product detector", "SSB", demodulateSSB, ["analog-audio", "requires-bfo"]));
  registry.register(decoder("cw-bfo", "CW beat-frequency oscillator", "CW", demodulateCW, ["morse-audio", "requires-bfo"]));
  registry.register(decoder("2fsk-slicer", "2-FSK symbol slicer", "2FSK", demodulate2FSK, ["digital-bits", "requires-symbol-rate"]));
  registry.register(decoder("psk-slicer", "BPSK/QPSK coherent slicer", "BPSK", (signal, options) => demodulatePSK(signal, { ...options, order: 2 }), ["digital-bits", "requires-carrier-and-timing"]));
  registry.register(decoder("qpsk-slicer", "QPSK coherent slicer", "QPSK", (signal, options) => demodulatePSK(signal, { ...options, order: 4 }), ["digital-bits", "requires-carrier-and-timing"]));
  registry.register(decoder("ofdm-symbol", "Configured OFDM symbol demapper", "OFDM", demodulateOFDMSymbol, ["digital-bits", "requires-synchronization-equalization-fec"]));
  return registry;
}
