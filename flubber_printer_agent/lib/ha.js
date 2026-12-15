// Printer state from Home Assistant, read through the Supervisor's proxy to HA's WebSocket API.
// Only the entities in the add-on's `entities` option are read, under the public key given for
// each, so nothing else in HA can leak to the relay. The HA token (SUPERVISOR_TOKEN) stays here.

// A line may name attributes to send too: "tray=sensor.ams_1_tray_1@color,type,empty". Only
// those, and only plain values (text, numbers, true/false); lists and objects are left out.
export const ENTITY_LINE = /^\s*([a-z][a-z0-9_]{0,31})\s*=\s*([a-z_]+\.[a-z0-9_]+)\s*(?:@\s*([a-z_][a-z0-9_]*(?:\s*,\s*[a-z_][a-z0-9_]*){0,7}))?\s*$/;

/** "progress=sensor.x2d_print_progress[@attr,...]" lines → Map(entity_id → { key, attrs }). */
export function parseEntities(list) {
  const map = new Map();
  for (const line of list || []) {
    const m = ENTITY_LINE.exec(line);
    if (!m) throw new Error(`entities: expected key=entity_id or key=entity_id@attribute,..., got "${line}"`);
    map.set(m[2], { key: m[1], attrs: m[3] ? m[3].split(",").map(a => a.trim()) : [] });
  }
  return map;
}

/** One HA state object → what goes public: the value, its unit, the attributes asked for. */
export function pick(s, attrs = []) {
  const out = { v: s.state };
  const u = s.attributes?.unit_of_measurement;
  if (u) out.u = u;
  const a = {};
  for (const name of attrs) {
    const x = s.attributes?.[name];
    if (typeof x === "string" || typeof x === "boolean" || (typeof x === "number" && Number.isFinite(x))) a[name] = x;
  }
  if (Object.keys(a).length) out.a = a;
  return out;
}

export class HomeAssistant {
  /**
   * onState(snapshot) gets { key: {v, u} } for every watched entity, after each change.
   * cameraSwitch: an entity id (e.g. input_boolean.printer_camera); onCamera(on) gets true when it's
   * "on" and false for anything else, missing included. It stays private: it's not in the state.
   * cameraDoor: a binary_sensor (e.g. the printer's door), "off" when closed. With it set, the
   * camera also needs the door closed; anything but "off" (open, missing, unavailable) means off.
   * onCamera(on) then gets switch on && door closed. It stays private too.
   */
  constructor({ url, token, entities, onState, cameraSwitch = null, cameraDoor = null, onCamera = () => {}, log = () => {}, WebSocketImpl = globalThis.WebSocket }) {
    Object.assign(this, { url, token, entities, onState, cameraSwitch, cameraDoor, onCamera, log, WebSocketImpl });
    this.switchOn = false;
    this.doorClosed = null;  // null: not heard yet
    this.state = {};
    this.retry = 1_000;
    this.closed = false;
  }

  start() {
    if (this.closed) return;
    const ws = new this.WebSocketImpl(this.url);
    this.ws = ws;
    let id = 0;
    const send = m => ws.send(JSON.stringify({ id: ++id, ...m }));
    let statesId = 0;

    ws.onmessage = ev => {
      let m;
      try { m = JSON.parse(ev.data); } catch { return; }
      if (m.type === "auth_required") ws.send(JSON.stringify({ type: "auth", access_token: this.token }));
      else if (m.type === "auth_invalid") { this.log(`Home Assistant: ${m.message}`); ws.close(); }
      else if (m.type === "auth_ok") {
        this.retry = 1_000;
        this.log("Home Assistant: connected");
        send({ type: "subscribe_events", event_type: "state_changed" });
        send({ type: "get_states" });
        statesId = id;
      } else if (m.type === "result" && m.id === statesId && m.success) {
        const state = {};
        let sw = null, door = null;
        for (const s of m.result) {
          const e = this.entities.get(s.entity_id);
          if (e) state[e.key] = pick(s, e.attrs);
          if (s.entity_id === this.cameraSwitch) sw = s;
          if (s.entity_id === this.cameraDoor) door = s;
        }
        if (this.cameraSwitch) {
          if (!sw) this.log(`Home Assistant: no entity ${this.cameraSwitch} (camera_switch): camera off`);
          this.switchOn = sw?.state === "on";
        }
        if (this.cameraDoor) {
          if (!door) { this.log(`Home Assistant: no entity ${this.cameraDoor} (camera_door): camera off`); this.doorClosed = false; }
          else this.setDoor(door);
        }
        this.emitCamera();
        for (const [eid, { key }] of this.entities) if (!state[key]) this.log(`Home Assistant: no entity ${eid} (for ${key})`);
        this.state = state;
        this.onState(this.state);
      } else if (m.type === "event" && m.event?.event_type === "state_changed") {
        const { entity_id, new_state } = m.event.data;
        if (this.cameraSwitch && entity_id === this.cameraSwitch) { this.switchOn = new_state?.state === "on"; this.emitCamera(); }
        if (this.cameraDoor && entity_id === this.cameraDoor) { this.setDoor(new_state); this.emitCamera(); }
        const e = this.entities.get(entity_id);
        if (!e) return;
        if (new_state) this.state[e.key] = pick(new_state, e.attrs); else delete this.state[e.key];
        this.onState(this.state);
      }
    };
    ws.onerror = () => {};
    ws.onclose = () => {
      if (this.ws !== ws || this.closed) return;
      this.log(`Home Assistant: disconnected; retrying in ${this.retry / 1000} s`);
      setTimeout(() => this.start(), this.retry);
      this.retry = Math.min(this.retry * 2, 60_000);
    };
  }

  /** The door's state ("off" is closed; anything else, null included, is open). Logs changes. */
  setDoor(s) {
    const closed = s?.state === "off";
    if (closed !== this.doorClosed) {
      this.log(closed ? `Home Assistant: ${this.cameraDoor} closed: camera allowed`
        : `Home Assistant: ${this.cameraDoor} is ${s?.state ?? "missing"} (camera_door): camera off`);
    }
    this.doorClosed = closed;
  }

  /** Tells onCamera whether the camera may run, if there's a switch or a door to ask. */
  emitCamera() {
    if (!this.cameraSwitch && !this.cameraDoor) return;
    this.onCamera((!this.cameraSwitch || this.switchOn) && (!this.cameraDoor || this.doorClosed === true));
  }

  close() {
    this.closed = true;
    this.ws?.close();
  }
}
