# Flubber printer agent (Home Assistant add-on)

Runs on the Home Assistant OS box. It keeps **one outbound WebSocket** to the relay of its
**target** site (`target`, default `printer.flubber.lol`) and sends:

- **state**: only the entities listed in the `entities` option, under the public names given
  there, read through HA's own API (the Supervisor proxies it; the HA token never leaves home).
  At most one update a second.
- **camera**: only between the relay's `start` and `stop`, which happen when someone opens or
  closes the camera on printer.flubber.lol. ffmpeg copies the printer's H.264 as-is (no
  re-encode) into fragmented MP4. With `camera_switch` set, also only while that Home
  Assistant toggle is on; with `camera_door` set, also only while the printer's door is closed.

Nothing listens at home and no port is opened. The relay can send only `start`, `stop`,
`keepalive` and `tick`; anything else is ignored. The camera also stops on its own if the
keepalives stop for 30 s or the connection drops, and it won't start more than once every 5 s.

## Install

1. **Printer:** on the X2D, turn on **LAN Only Liveview** (Settings → Network). Full LAN-only
   mode isn't needed. Note the printer's IP and **access code** (same screen).
2. **Add this repository** to Home Assistant: Settings → Add-ons → Add-on store → ⋮ →
   **Repositories**, paste `https://github.com/brandonrwin/home-assistant-addons`, Add.
3. **Flubber printer agent** appears in the store. Install it (HA builds it on the box, a minute
   or two).
4. **Configuration:**
   - `token`: the agent token the relay's deploy (printer.flubber.lol `relay/scripts/deploy.sh`) printed on its first run.
   - `printer_ip`, `access_code`: from step 1. Leave both empty to send the state only (no camera).
   - `entities`: `key=entity_id`, one per line. Check the ids in Settings → Devices → your
     printer (ha-bambulab names them after the printer, e.g. `sensor.x2d_print_progress`).
     Add `@attribute,...` (up to 8) to send some of an entity's attributes too, e.g. a tray's
     filament colour: `ams1_tray1=sensor.x2d_ams_1_tray_1@type,color,empty,active`. Only plain
     values go (text, numbers, true/false). Everything listed here becomes public, so leave out
     anything you wouldn't show: file names (`task_name`, `gcode_filename`), the printable
     objects' names, the IP address, the serial number.

     The keys the page knows (the defaults list them all, with their ha-bambulab entities):
     - the print: `status`, `error`, `stage` (@step,total_steps), `progress`, `remaining`,
       `elapsed`, `start_time`, `end_time`, `layer`, `layers`, `length`, `speed` (@modifier),
       `plate`, `objects`, `skipped`
     - temperatures: `nozzle`, `bed`, `chamber`, each with a `_target`; `nozzle_left`,
       `nozzle_right` (and `_target`), `active_nozzle`; fans `fan_part`, `fan_aux_left`,
       `fan_aux_right`, `fan_exhaust`, `fan_heatbreak`; `airduct`
     - filament: `active_tray`; per AMS unit N: `amsN_status`, `amsN_active`, `amsN_humidity`,
       `amsN_humidity_index`, `amsN_temp`, `amsN_drying`, `amsN_drying_left`, and
       `amsN_tray1`…`amsN_tray4` (@type,color,color_name,empty,active,remain); external spools
       `ext1`, `ext2`
5. Start it and watch the **Log** tab: `relay: connected` and `Home Assistant: connected`.

## The watch key

The camera is only for people you give the link `https://printer.flubber.lol/#watch=KEY`, where
KEY is the `watch_key` option. With a wrong or missing key the page shows the printer's state but
no **Watch** button. Change the key (and restart the add-on) to cut everyone off: anyone watching
is hung up on, and old links stop working. Leave it empty and nobody can watch. Pick something
long and random (wrong guesses are limited, but a short key is still guessable).

## The camera switch

To turn the camera off from Home Assistant without stopping the add-on:

1. Settings → Devices & services → Helpers → **Create helper** → **Toggle**. Name it, say,
   "Printer camera": its id is `input_boolean.printer_camera`.
2. Set the add-on's `camera_switch` option to that id and restart the add-on.

While the toggle is **off**, ffmpeg doesn't run whatever the relay asks (a running stream stops
within a second), viewers are hung up on, and the page hides its **Watch** button. The printer's
state still shows. Turn it back on and the button comes back. It works from the HA app, a
dashboard or an automation (e.g. off when nobody's home). If the entity doesn't exist, or
Home Assistant hasn't said yet, the camera stays off. Leave `camera_switch` empty for no switch.

`camera_door` does the same for the printer's door: set it to the door's binary_sensor (e.g.
`binary_sensor.x2d_door`, "off" when closed) and the camera runs only while the door is closed,
and the switch, if any, is on. Opening the door stops a running stream within a second, the same
way. If the door entity is missing, unknown or unavailable, it counts as open: camera off. Leave
`camera_door` empty for no door check. Like the switch, the door is never sent to the page.

`camera_url` overrides the printer's address (any ffmpeg input); `test` sends a test pattern,
for trying the pipeline without the printer.

## Target

`target` is the site the agent feeds. The agent fetches `https://<target>/.well-known/flubber-printer.json`,
`{"relay": "wss://…/agent"}`, and connects to that relay (printer.flubber.lol's is
`wss://vps.flubber.lol/printer/agent`: the site is on Vercel, which can't take WebSockets). It
looks again on every reconnect, so the site can move its relay; if the lookup fails it uses the last
relay it got. `relay_url`, if set, skips the lookup and connects there directly.

## Tests

```sh
cd agent && npm test     # needs ffmpeg with libx264
```

The relay it connects to is `relay/` in printer.flubber.lol (private), deployed to the VPS. The
two speak a small protocol over one WebSocket:

- agent → relay: `{"type":"hello","token","camera","watchKey"}` first, then `{"type":"state","state"}`
  (state: `{ key: {v, u?, a?} }`, `a` the attributes asked for),
  `{"type":"video","status"}`, `{"type":"camera","on"}`, and binary video: first byte 1 = init
  segment, 2 = media segment, then the fragmented-MP4 bytes.
- relay → agent: `start`, `stop`, `keepalive` (every 10 s while watched), `tick` (every 20 s).

To ship a change, bump `version` in `config.yaml`; Home Assistant offers the update.
