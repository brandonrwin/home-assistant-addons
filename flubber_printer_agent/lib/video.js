// The camera, on demand: ffmpeg runs only between the relay's "start" and "stop". It copies the
// printer's H.264 as-is (no re-encode) into fragmented MP4, which goes up as binary messages:
// first byte 1 = init, 2 = segment, then the bytes.
//
// Fail-safes, so a lost "stop" can't leave the camera streaming:
//   - no "keepalive" from the relay for KEEPALIVE_TIMEOUT → stop
//   - the relay connection drops → the caller calls stop()
//   - starts are spaced at least MIN_START_GAP apart; after a crash, retries back off to 60 s
//
// The camera switch in Home Assistant (setEnabled) overrides all of it: while it's off, ffmpeg
// doesn't run, whatever the relay asks.

import { spawn as nodeSpawn } from "node:child_process";
import { Fmp4Splitter } from "./fmp4.js";

export const KIND_INIT = 1;
export const KIND_SEGMENT = 2;

const KEEPALIVE_TIMEOUT = 30_000;
const MIN_START_GAP = 5_000;
const MAX_BACKOFF = 60_000;
const MAX_QUEUED = 4 * 1024 * 1024; // relay connection backed up past this: drop segments

/** ffmpeg arguments for a camera URL. "test" is a synthetic pattern, for trying the pipeline. */
export function ffmpegArgs(url) {
  const out = ["-an", "-f", "mp4", "-movflags", "frag_keyframe+empty_moov+default_base_moof", "pipe:1"];
  const quiet = ["-hide_banner", "-loglevel", "error", "-nostdin"];
  if (url === "test") {
    return [...quiet, "-re", "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=15",
      "-c:v", "libx264", "-preset", "veryfast", "-tune", "zerolatency", "-pix_fmt", "yuv420p",
      "-g", "15", ...out];
  }
  const input = /^rtsps?:/.test(url) ? ["-rtsp_transport", "tcp", "-timeout", "10000000"] : [];
  // The printer's certificate is issued to its serial number by Bambu's own CA, so it never
  // verifies against an IP address, and ffmpeg can't be given the CA and name for RTSP. Newer
  // ffmpeg (8+) verifies by default and refuses it: turn that off. The stream stays on the LAN.
  if (/^rtsps:/.test(url)) input.unshift("-tls_verify", "0");
  return [...quiet, ...input, "-i", url, "-c:v", "copy", ...out];
}

/** Hides the access code in URLs before they go in a log or up to the relay. */
export const redact = s => String(s).replace(/(\w+:\/\/[^:/@\s]*:)[^@\s]*@/g, "$1***@");

export class Video {
  /**
   * send(text|Buffer) → boolean (false: not connected), buffered() → bytes queued to the relay,
   * log(msg), spawn: child_process.spawn (swappable in tests), enabled: the camera switch.
   */
  constructor({ url, send, buffered = () => 0, log = () => {}, spawn = nodeSpawn, now = Date.now, enabled = true }) {
    Object.assign(this, { url, send, buffered, log, spawn, now, enabled });
    this.wanted = false;
    this.proc = null;
    this.lastKeepalive = 0;
    this.lastStart = -Infinity;
    this.backoff = MIN_START_GAP;
    this.retryTimer = null;
    this.watchdog = setInterval(() => this.check(), 5_000);
    this.watchdog.unref?.();
  }

  status(status, message) {
    this.send(JSON.stringify({ type: "video", status, ...(message ? { message: redact(message).slice(0, 300) } : {}) }));
  }

  /** From the relay. */
  command(type) {
    if (type === "start") {
      this.lastKeepalive = this.now();
      this.wanted = true;
      if (!this.enabled) { this.status("disabled"); return; }
      this.#run();
    }
    else if (type === "keepalive") this.lastKeepalive = this.now();
    else if (type === "stop") this.stop();
  }

  /** The camera switch. Off: ffmpeg stops now and won't start until it's on again. */
  setEnabled(on) {
    if (on === this.enabled) return;
    this.enabled = on;
    this.log(`camera: switched ${on ? "on" : "off"} in Home Assistant`);
    if (on) { if (this.wanted) this.#run(); else this.status("stopped"); return; }
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.backoff = MIN_START_GAP;
    if (this.proc) this.#kill(); // its close handler reports "disabled"
    else if (this.wanted) this.status("disabled");
  }

  stop() {
    const was = this.wanted;
    this.wanted = false;
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.backoff = MIN_START_GAP;
    if (this.proc) this.#kill();   // its close handler reports "stopped"
    else if (was) this.status("stopped");
  }

  close() {
    this.stop();
    clearInterval(this.watchdog);
  }

  /** The watchdog: runs every 5 s. */
  check() {
    if (this.wanted && this.now() - this.lastKeepalive > KEEPALIVE_TIMEOUT) {
      this.log("no keepalive from the relay: stopping the camera");
      this.stop();
    }
  }

  #run() {
    if (this.proc || this.retryTimer || !this.wanted || !this.enabled) return;
    const wait = this.lastStart + MIN_START_GAP - this.now();
    if (wait > 0) {
      this.retryTimer = setTimeout(() => { this.retryTimer = null; this.#run(); }, wait);
      return;
    }
    this.lastStart = this.now();
    this.status("starting");
    this.log(`camera: starting ${redact(this.url)}`);

    const proc = this.spawn("ffmpeg", ffmpegArgs(this.url), { stdio: ["ignore", "pipe", "pipe"] });
    this.proc = proc;
    const splitter = new Fmp4Splitter();
    let stderr = "", live = false, dropped = 0;

    proc.stdout.on("data", chunk => {
      let pieces;
      try { pieces = splitter.push(chunk); } catch (err) { stderr += `\n${err.message}`; this.#kill(); return; }
      for (const { kind, data } of pieces) {
        if (kind === "segment" && this.buffered() > MAX_QUEUED) { dropped++; continue; }
        if (dropped) { this.log(`camera: relay connection slow, dropped ${dropped} segment(s)`); dropped = 0; }
        this.send(Buffer.concat([Buffer.of(kind === "init" ? KIND_INIT : KIND_SEGMENT), data]));
        if (kind === "segment" && !live) {
          live = true;
          this.backoff = MIN_START_GAP;
          this.status("live");
        }
      }
    });
    proc.stderr.on("data", d => { stderr = (stderr + d).slice(-2000); });
    proc.on("error", err => { stderr += `\n${err.message}`; });
    proc.on("close", (code, signal) => {
      if (this.proc === proc) this.proc = null;
      clearTimeout(proc.killTimer);
      if (!this.wanted) { this.log("camera: stopped"); this.status("stopped"); return; }
      if (!this.enabled) { this.log("camera: stopped (switched off)"); this.status("disabled"); return; }
      if (proc.stopping) { this.#run(); return; } // stopped, then started again before it exited
      const why = stderr.trim().split("\n").filter(Boolean).pop() || `ffmpeg exited (${signal || code})`;
      this.log(`camera: ${redact(why)}; retrying in ${this.backoff / 1000} s`);
      this.status("error", why);
      this.retryTimer = setTimeout(() => { this.retryTimer = null; this.#run(); }, this.backoff);
      this.backoff = Math.min(this.backoff * 2, MAX_BACKOFF);
    });
  }

  #kill() {
    const proc = this.proc;
    if (!proc || proc.stopping) return;
    proc.stopping = true;
    proc.kill("SIGTERM");
    proc.killTimer = setTimeout(() => proc.kill("SIGKILL"), 3_000);
    proc.killTimer.unref?.();
  }
}
