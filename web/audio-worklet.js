class ZMic extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const targetChunk = Math.max(
      512,
      Number(options && options.processorOptions && options.processorOptions.targetChunk) || 1536
    );
    this.b = new Float32Array(targetChunk);
    this.o = 0;
  }

  process(ins) {
    const ch = ins && ins[0] && ins[0][0];
    if (ch) {
      let i = 0;
      while (i < ch.length) {
        const n = Math.min(ch.length - i, this.b.length - this.o);
        this.b.set(ch.subarray(i, i + n), this.o);
        this.o += n;
        i += n;
        if (this.o >= this.b.length) {
          const out = this.b.slice();
          this.port.postMessage(out, [out.buffer]);
          this.o = 0;
        }
      }
    }
    return true;
  }
}

registerProcessor('zandila-mic', ZMic);
