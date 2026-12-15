// Splits ffmpeg's fragmented-MP4 output (a byte stream cut at arbitrary points) into whole pieces:
// one "init" (ftyp + moov: what a player needs before any frames) and then "segment"s (moof + mdat,
// one per fragment). ffmpeg runs with -movflags frag_keyframe, so every segment starts on a keyframe:
// a viewer can join at any segment.

const MAX_BOX = 32 * 1024 * 1024; // a fragment is one GOP; anything this big means the stream is broken

export class Fmp4Splitter {
  constructor() {
    this.chunks = [];
    this.length = 0;
    this.init = [];
    this.initDone = false;
    this.segment = [];
  }

  /** Feed bytes; returns [{ kind: "init" | "segment", data: Buffer }] completed by them. */
  push(chunk) {
    this.chunks.push(chunk);
    this.length += chunk.length;
    const out = [];
    for (;;) {
      if (this.length < 8) break;
      const head = this.#peek(Math.min(16, this.length));
      let size = head.readUInt32BE(0);
      const type = head.toString("latin1", 4, 8);
      let header = 8;
      if (size === 1) {
        if (head.length < 16) break;
        size = Number(head.readBigUInt64BE(8));
        header = 16;
      } else if (size === 0) {
        throw new Error(`fmp4: box "${type}" runs to end of stream; not a fragmented MP4`);
      }
      if (size < header || size > MAX_BOX) throw new Error(`fmp4: bad box size ${size} for "${type}"`);
      if (this.length < size) break;
      this.#box(type, this.#take(size), out);
    }
    return out;
  }

  #box(type, box, out) {
    if (!this.initDone) {
      if (type === "ftyp" || type === "moov") this.init.push(box);
      if (type === "moov") {
        this.initDone = true;
        out.push({ kind: "init", data: Buffer.concat(this.init) });
        this.init = [];
      }
      return;
    }
    if (type === "moof") {
      this.segment = [box];
    } else if (this.segment.length) {
      this.segment.push(box);
      if (type === "mdat") {
        out.push({ kind: "segment", data: Buffer.concat(this.segment) });
        this.segment = [];
      }
    }
    // Anything else between fragments (styp, sidx, prft, mfra) isn't needed by MSE.
  }

  #flatten() {
    if (this.chunks.length > 1) this.chunks = [Buffer.concat(this.chunks, this.length)];
    return this.chunks[0];
  }

  #peek(n) {
    return this.chunks[0].length >= n ? this.chunks[0] : this.#flatten();
  }

  #take(n) {
    const all = this.#flatten();
    const box = all.subarray(0, n);
    const rest = all.subarray(n);
    this.chunks = rest.length ? [rest] : [];
    this.length = rest.length;
    return box;
  }
}
