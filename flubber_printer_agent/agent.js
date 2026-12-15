// Flubber printer agent: a Home Assistant add-on. It keeps one outbound WebSocket to the relay on
// the VPS and sends the printer's state over it. The camera runs only while the relay says
// "start" (someone is watching) and keeps getting "keepalive"; see lib/video.js.
//
// Nothing listens here. The only things the relay can ask for are start, stop, keepalive and tick.
// With camera_switch set, the camera also needs that Home Assistant entity to be "on".

import { readFileSync } from "node:fs";
import { HomeAssistant, parseEntities } from "./lib/ha.js";
import { Video, redact } from "./lib/video.js";

const STATE_INTERVAL = 1_000;   // at most one state message a second
const RELAY_SILENCE = 60_000;   // the relay ticks every 20 s; nothing for this long: reconnect

const log = msg => console.log(`${new Date().toISOString()} ${msg}`);

function loadOptions() {
  const file = process.env.OPTIONS_FILE || "/data/options.json";
  const o = JSON.parse(readFileSync(file, "utf8"));
  for (const k of ["relay_url", "token"]) if (!o[k]) throw new Error(`option ${k} is required`);
  if (!/^wss:\/\//.test(o.relay_url) && !o.allow_insecure) throw new Error("relay_url must start with wss://");
  // No camera settings: run state-only (the camera stays off and the page hides Watch) rather
  // than refusing to start, so the state works before the access code is known.
  let camera = o.camera_url?.trim() || null;
  if (!camera && o.printer_ip && o.access_code)
    camera = `rtsps://bblp:${encodeURIComponent(o.access_code)}@${o.printer_ip.trim()}:322/streaming/live/1`;
  const cameraSwitch = o.camera_switch?.trim() || null;
  if (cameraSwitch && !/^[a-z_]+\.[a-z0-9_]+$/.test(cameraSwitch)) throw new Error(`camera_switch: expected an entity id, got "${cameraSwitch}"`);
  return { relay: o.relay_url, token: o.token, camera, cameraSwitch, entities: parseEntities(o.entities) };
}

export function main() {
  const opt = loadOptions();
  if (!opt.camera) log("camera: no printer_ip and access_code (or camera_url) set: state only, camera off");
  let ws = null;
  let lastHeard = 0;
  let retry = 1_000;
  let latest = null, sentAt = 0, stateTimer = null;

  const send = data => {
    if (ws?.readyState !== 1) return false;
    ws.send(data);
    return true;
  };

  // No switch: the camera is always allowed. A switch: off until Home Assistant says it's on.
  // No camera configured: always off, whatever the switch says.
  let cameraOn = !!opt.camera && !opt.cameraSwitch;
  const video = new Video({ url: opt.camera, send, buffered: () => ws?.bufferedAmount ?? 0, log, enabled: cameraOn });
  const onCamera = on => {
    on = on && !!opt.camera;
    if (on === cameraOn) return;
    cameraOn = on;
    video.setEnabled(on);
    send(JSON.stringify({ type: "camera", on }));
  };

  const flushState = () => {
    stateTimer = null;
    if (!latest || !send(JSON.stringify({ type: "state", state: latest }))) return;
    sentAt = Date.now();
  };
  const queueState = state => {
    latest = state;
    if (stateTimer) return;
    stateTimer = setTimeout(flushState, Math.max(0, sentAt + STATE_INTERVAL - Date.now()));
  };

  const connect = () => {
    log(`relay: connecting to ${redact(opt.relay)}`);
    const sock = new WebSocket(opt.relay);
    sock.binaryType = "arraybuffer";
    ws = sock;
    sock.onopen = () => {
      retry = 1_000;
      lastHeard = Date.now();
      sock.send(JSON.stringify({ type: "hello", token: opt.token, camera: cameraOn }));
      log("relay: connected");
      if (latest) queueState(latest);
    };
    sock.onmessage = ev => {
      lastHeard = Date.now();
      if (typeof ev.data !== "string") return;
      let m;
      try { m = JSON.parse(ev.data); } catch { return; }
      if (["start", "stop", "keepalive"].includes(m.type)) video.command(m.type);
    };
    sock.onerror = () => {};
    sock.onclose = ev => {
      if (ws !== sock) return;
      ws = null;
      video.stop();
      const why = ev.code === 4001 ? " (bad token?)" : ev.code === 4000 ? " (replaced by another agent)" : "";
      log(`relay: closed ${ev.code}${why}; reconnecting in ${retry / 1000} s`);
      setTimeout(connect, retry);
      retry = Math.min(retry * 2, ev.code === 4001 ? 300_000 : 60_000);
    };
  };

  setInterval(() => {
    if (ws?.readyState === 1 && Date.now() - lastHeard > RELAY_SILENCE) {
      log("relay: silent for a minute; reconnecting");
      ws.close();
    }
  }, 10_000);

  const ha = new HomeAssistant({
    url: process.env.HA_URL || "ws://supervisor/core/websocket",
    token: process.env.SUPERVISOR_TOKEN,
    entities: opt.entities,
    onState: queueState,
    cameraSwitch: opt.cameraSwitch,
    onCamera,
    log,
  });
  if (process.env.SUPERVISOR_TOKEN) ha.start();
  else log("Home Assistant: no SUPERVISOR_TOKEN (not running as an add-on?); sending no state");

  connect();
  const quit = () => { video.close(); ha.close(); ws?.close(); process.exit(0); };
  process.on("SIGTERM", quit);
  process.on("SIGINT", quit);
}

main();
