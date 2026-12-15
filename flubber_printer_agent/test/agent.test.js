import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Fmp4Splitter } from "../lib/fmp4.js";
import { Video, ffmpegArgs, redact, KIND_INIT, KIND_SEGMENT } from "../lib/video.js";
import { parseEntities, pick, HomeAssistant } from "../lib/ha.js";
import { EventEmitter } from "node:events";

function fakeSpawner(procs) {
  return () => {
    const p = new EventEmitter();
    p.stdout = new EventEmitter(); p.stderr = new EventEmitter();
    p.kill = () => setImmediate(() => p.emit("close", null, "SIGTERM"));
    procs.push(p);
    return p;
  };
}

const box = (type, body = Buffer.alloc(4)) => {
  const b = Buffer.alloc(8 + body.length);
  b.writeUInt32BE(b.length, 0);
  b.write(type, 4, "latin1");
  body.copy(b, 8);
  return b;
};

test("splitter: init, then one segment per moof+mdat, across any chunking", () => {
  const stream = Buffer.concat([box("ftyp"), box("moov", Buffer.alloc(40)), box("styp"), box("moof"), box("mdat", Buffer.alloc(100)), box("moof"), box("mdat")]);
  for (const size of [1, 3, 7, 50, stream.length]) {
    const s = new Fmp4Splitter();
    const out = [];
    for (let i = 0; i < stream.length; i += size) out.push(...s.push(stream.subarray(i, i + size)));
    assert.deepEqual(out.map(p => p.kind), ["init", "segment", "segment"], `chunk size ${size}`);
    assert.equal(out[0].data.length, 8 + 4 + 8 + 40);
    assert.equal(out[1].data.length, 12 + 108);
  }
});

test("splitter: refuses a bogus box", () => {
  const bad = Buffer.alloc(8);
  bad.writeUInt32BE(0, 0);
  bad.write("moov", 4);
  assert.throws(() => new Fmp4Splitter().push(bad));
});

test("splitter: real ffmpeg output (copy remux, as from the printer)", () => {
  const dir = mkdtempSync(join(tmpdir(), "agent-"));
  const src = join(dir, "src.mp4");
  execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=320x240:rate=10", "-t", "3",
    "-c:v", "libx264", "-g", "10", "-pix_fmt", "yuv420p", src]);
  const out = execFileSync("ffmpeg", ffmpegArgs(src), { maxBuffer: 1 << 26 });
  const pieces = new Fmp4Splitter().push(out);
  assert.equal(pieces[0].kind, "init");
  assert.ok(pieces[0].data.includes(Buffer.from("avcC")), "init carries the H.264 config");
  const segs = pieces.filter(p => p.kind === "segment");
  assert.ok(segs.length >= 3, `got ${segs.length} segments`);
  // Everything is accounted for except the index ffmpeg appends at the end (mfra), which is skipped.
  const used = segs.reduce((n, p) => n + p.data.length, 0) + pieces[0].data.length;
  assert.equal(out.toString("latin1", used + 4, used + 8), "mfra");
  assert.equal(out.readUInt32BE(used), out.length - used);
});

test("redact hides the access code", () => {
  assert.equal(redact("rtsps://bblp:12345678@10.0.0.5:322/streaming/live/1"), "rtsps://bblp:***@10.0.0.5:322/streaming/live/1");
  assert.equal(redact("error opening rtsps://bblp:abc@h:322/x: 401"), "error opening rtsps://bblp:***@h:322/x: 401");
});

test("entities option", () => {
  const m = parseEntities(["progress=sensor.x2d_print_progress", " bed = sensor.x2d_bed_temperature "]);
  assert.deepEqual(m.get("sensor.x2d_print_progress"), { key: "progress", attrs: [] });
  assert.deepEqual(m.get("sensor.x2d_bed_temperature"), { key: "bed", attrs: [] });
  assert.deepEqual(parseEntities(["tray=sensor.ams_1_tray_1@color, type,empty"]).get("sensor.ams_1_tray_1"), { key: "tray", attrs: ["color", "type", "empty"] });
  assert.throws(() => parseEntities(["Bad=sensor.x"]));
  assert.throws(() => parseEntities(["progress"]));
  assert.throws(() => parseEntities(["tray=sensor.x@"]));
  assert.throws(() => parseEntities(["tray=sensor.x@Color"]));
  assert.deepEqual(pick({ state: "42", attributes: { unit_of_measurement: "%", friendly_name: "secret" } }), { v: "42", u: "%" });
  const tray = { state: "Bambu PLA Matte", attributes: { color: "#FFF144FF", empty: false, remain: -1, cols: ["#FFF144FF"], objects: { a: 1 }, tag_uid: "secret" } };
  assert.deepEqual(pick(tray, ["color", "empty", "remain", "cols", "objects", "missing"]),
    { v: "Bambu PLA Matte", a: { color: "#FFF144FF", empty: false, remain: -1 } }, "only the attributes asked for, plain values only");
});

test("video: start streams the test pattern, stop ends it", async () => {
  const sent = [];
  const v = new Video({ url: "test", send: d => { sent.push(d); return true; } });
  v.command("start");
  const deadline = Date.now() + 15_000;
  while (sent.filter(d => Buffer.isBuffer(d) && d[0] === KIND_SEGMENT).length < 2) {
    assert.ok(Date.now() < deadline, "no segments in 15 s");
    await new Promise(r => setTimeout(r, 100));
  }
  const media = sent.filter(Buffer.isBuffer);
  assert.equal(media[0][0], KIND_INIT);
  const statuses = sent.filter(d => typeof d === "string").map(d => JSON.parse(d).status);
  assert.deepEqual(statuses.slice(0, 2), ["starting", "live"]);
  v.command("stop");
  while (!sent.some(d => typeof d === "string" && JSON.parse(d).status === "stopped")) {
    assert.ok(Date.now() < deadline + 5_000, "didn't stop");
    await new Promise(r => setTimeout(r, 50));
  }
  assert.equal(v.proc, null);
  v.close();
});

test("video: stops by itself when the keepalives stop", async () => {
  let t = 0;
  const procs = [];
  const fakeSpawn = fakeSpawner(procs);
  const sent = [];
  const v = new Video({ url: "test", send: d => { sent.push(d); return true; }, spawn: fakeSpawn, now: () => t });
  t = 100_000;
  v.command("start");
  assert.equal(procs.length, 1);
  t += 20_000; v.command("keepalive");
  t += 25_000; v.check();
  assert.ok(v.proc, "still running: a keepalive came 25 s ago");
  t += 10_000; v.check();
  assert.equal(v.wanted, false);
  await new Promise(r => setImmediate(r));
  assert.equal(v.proc, null);
  v.close();
});

test("video: a second start within 5 s waits; a crash retries with backoff", async () => {
  let t = 1_000_000;
  const procs = [];
  const fakeSpawn = fakeSpawner(procs);
  const v = new Video({ url: "test", send: () => true, spawn: fakeSpawn, now: () => t });
  v.command("start");
  assert.equal(procs.length, 1);
  procs[0].emit("close", 1, null);           // crashed
  assert.equal(v.proc, null);
  assert.ok(v.retryTimer, "a retry is scheduled");
  v.command("start");                          // doesn't bypass the backoff
  assert.equal(procs.length, 1);
  v.close();
  assert.equal(v.retryTimer, null);
});


test("video: stop then start before ffmpeg has exited restarts it, without an error", async () => {
  let t = 5_000_000;
  const procs = [], sent = [];
  const v = new Video({ url: "test", send: d => { sent.push(d); return true; }, spawn: fakeSpawner(procs), now: () => t });
  v.command("start");
  v.command("stop");
  v.command("start");                          // the first ffmpeg is still exiting
  assert.equal(procs.length, 1);
  t += 6_000;
  await new Promise(r => setImmediate(r));     // now it has exited
  assert.equal(procs.length, 2);
  assert.ok(!sent.some(d => JSON.parse(d).status === "error"));
  v.close();
});

test("video: the camera switch overrides the relay", async () => {
  let t = 9_000_000;
  const procs = [], sent = [];
  const statuses = () => sent.filter(d => typeof d === "string").map(d => JSON.parse(d).status);
  const v = new Video({ url: "test", send: d => { sent.push(d); return true; }, spawn: fakeSpawner(procs), now: () => t, enabled: false });
  v.command("start");                          // switched off: no ffmpeg
  assert.equal(procs.length, 0);
  assert.deepEqual(statuses(), ["disabled"]);
  v.setEnabled(true);                          // on, and someone's still watching: starts
  assert.equal(procs.length, 1);
  v.setEnabled(false);                         // off while streaming: killed, reported
  await new Promise(r => setImmediate(r));
  assert.equal(v.proc, null);
  assert.equal(statuses().at(-1), "disabled");
  t += 10_000;
  v.command("start");                          // the relay asking again changes nothing
  assert.equal(procs.length, 1);
  v.close();
});

test("home assistant: the camera switch is read, missing means off, and stays private", () => {
  const socks = [];
  class FakeWS { constructor() { this.out = []; socks.push(this); } send(d) { this.out.push(JSON.parse(d)); } close() {} }
  const calls = [], states = [];
  const ha = new HomeAssistant({ url: "x", token: "t", entities: parseEntities(["progress=sensor.p"]), WebSocketImpl: FakeWS,
    cameraSwitch: "input_boolean.cam", onCamera: on => calls.push(on), onState: s => states.push(JSON.parse(JSON.stringify(s))) });
  ha.start();
  const ws = socks[0], msg = m => ws.onmessage({ data: JSON.stringify(m) });
  msg({ type: "auth_required" });
  msg({ type: "auth_ok" });
  const statesId = ws.out.find(m => m.type === "get_states").id;
  msg({ id: statesId, type: "result", success: true, result: [{ entity_id: "sensor.p", state: "5", attributes: {} }] });
  assert.deepEqual(calls, [false], "no such entity: off");
  const change = (entity_id, state) => msg({ type: "event", event: { event_type: "state_changed", data: { entity_id, new_state: state && { state, attributes: {} } } } });
  change("input_boolean.cam", "on");
  change("input_boolean.cam", "unavailable");
  change("input_boolean.cam", "on");
  change("input_boolean.cam", null);          // deleted
  assert.deepEqual(calls, [false, true, false, true, false]);
  assert.deepEqual(states, [{ progress: { v: "5" } }], "the switch never goes into the public state");
  ha.close();
});

function fakeHA(opts, initial) {
  const socks = [];
  class FakeWS { constructor() { this.out = []; socks.push(this); } send(d) { this.out.push(JSON.parse(d)); } close() {} }
  const calls = [], states = [], logs = [];
  const ha = new HomeAssistant({ url: "x", token: "t", entities: parseEntities(["progress=sensor.p"]), WebSocketImpl: FakeWS,
    onCamera: on => calls.push(on), onState: s => states.push(JSON.parse(JSON.stringify(s))), log: l => logs.push(l), ...opts });
  ha.start();
  const ws = socks[0], msg = m => ws.onmessage({ data: JSON.stringify(m) });
  msg({ type: "auth_required" });
  msg({ type: "auth_ok" });
  const statesId = ws.out.find(m => m.type === "get_states").id;
  msg({ id: statesId, type: "result", success: true, result: [{ entity_id: "sensor.p", state: "5", attributes: {} },
    ...Object.entries(initial).map(([entity_id, state]) => ({ entity_id, state, attributes: {} }))] });
  const change = (entity_id, state) => msg({ type: "event", event: { event_type: "state_changed", data: { entity_id, new_state: state && { state, attributes: {} } } } });
  return { ha, calls, states, logs, change };
}

const LIGHT = "light.chamber", DOOR = "binary_sensor.door";

test("home assistant: the door opening stops the camera, closing it (light on) allows it", () => {
  const { ha, calls, states, logs, change } = fakeHA({ cameraSwitch: LIGHT, cameraDoor: DOOR }, { [LIGHT]: "on", [DOOR]: "off" });
  assert.deepEqual(calls, [true], "light on, door closed: allowed");
  change(DOOR, "on");
  assert.equal(calls.at(-1), false, "door open: off");
  assert.ok(logs.some(l => l.includes(DOOR) && l.includes("camera off")), "logged");
  change(DOOR, "off");
  assert.equal(calls.at(-1), true, "door closed again: allowed");
  change(LIGHT, "off");
  assert.equal(calls.at(-1), false, "door closed but light off: off");
  change(DOOR, "on");
  change(LIGHT, "on");
  assert.equal(calls.at(-1), false, "light on but door open: off");
  assert.deepEqual(states, [{ progress: { v: "5" } }], "the door never goes into the public state");
  ha.close();
});

test("home assistant: a missing, unknown or unavailable door means off", () => {
  const a = fakeHA({ cameraSwitch: LIGHT, cameraDoor: DOOR }, { [LIGHT]: "on" });
  assert.deepEqual(a.calls, [false], "no such door entity: off");
  assert.ok(a.logs.some(l => l.includes(`no entity ${DOOR}`)));
  a.change(DOOR, "off");
  assert.equal(a.calls.at(-1), true);
  for (const st of ["unknown", "unavailable", null]) {
    a.change(DOOR, "off");
    a.change(DOOR, st);
    assert.equal(a.calls.at(-1), false, `door ${st}: off`);
  }
  a.ha.close();
  const b = fakeHA({ cameraDoor: DOOR }, { [DOOR]: "off" });
  assert.deepEqual(b.calls, [true], "door only, closed: allowed");
  b.change(DOOR, "on");
  assert.deepEqual(b.calls, [true, false]);
  b.ha.close();
});

test("home assistant: no door option keeps the switch-only behaviour", () => {
  const { ha, calls, change } = fakeHA({ cameraSwitch: LIGHT }, { [LIGHT]: "on", [DOOR]: "on" });
  assert.deepEqual(calls, [true], "door open is ignored without camera_door");
  change(DOOR, "off");
  change(DOOR, "on");
  assert.deepEqual(calls, [true], "door changes don't call onCamera");
  change(LIGHT, "off");
  assert.deepEqual(calls, [true, false]);
  ha.close();
  const none = fakeHA({}, { [LIGHT]: "on", [DOOR]: "on" });
  assert.deepEqual(none.calls, [], "neither switch nor door: onCamera never called");
  none.ha.close();
});

import { wellKnownUrl, resolveRelay } from "../lib/target.js";

test("ffmpeg args: rtsps turns TLS verification off (printer cert is for its serial), rtsp doesn't", () => {
  const s = ffmpegArgs("rtsps://bblp:x@10.0.0.2:322/streaming/live/1");
  assert.equal(s[s.indexOf("-tls_verify") + 1], "0");
  assert.ok(s.indexOf("-tls_verify") < s.indexOf("-i"));
  assert.ok(!ffmpegArgs("rtsp://10.0.0.2/x").includes("-tls_verify"));
  assert.ok(!ffmpegArgs("test").includes("-tls_verify"));
});

test("target: host name or URL → well-known URL; https only unless insecure", () => {
  const w = "/.well-known/flubber-printer.json";
  assert.equal(wellKnownUrl("printer.flubber.lol"), `https://printer.flubber.lol${w}`);
  assert.equal(wellKnownUrl(" https://printer.flubber.lol/some/page "), `https://printer.flubber.lol${w}`);
  assert.throws(() => wellKnownUrl("http://printer.flubber.lol"), /https/);
  assert.equal(wellKnownUrl("http://localhost:8080", true), `http://localhost:8080${w}`);
  assert.throws(() => wellKnownUrl(""), /empty/);
});

test("target: resolveRelay reads the site's relay, refuses anything but wss://", async () => {
  const site = body => async url => {
    assert.equal(url, "https://example.test/.well-known/flubber-printer.json");
    return { ok: true, status: 200, json: async () => body };
  };
  assert.equal(await resolveRelay({ target: "example.test", fetchImpl: site({ relay: "wss://r.test/agent" }) }), "wss://r.test/agent");
  await assert.rejects(resolveRelay({ target: "example.test", fetchImpl: site({ relay: "ws://r.test/agent" }) }), /wss/);
  await assert.rejects(resolveRelay({ target: "example.test", fetchImpl: site({}) }), /wss/);
  assert.equal(await resolveRelay({ target: "example.test", allowInsecure: true, fetchImpl: site({ relay: "ws://r.test/agent" }) }), "ws://r.test/agent");
  const notFound = async () => ({ ok: false, status: 404, json: async () => ({}) });
  await assert.rejects(resolveRelay({ target: "example.test", fetchImpl: notFound }), /HTTP 404/);
});
