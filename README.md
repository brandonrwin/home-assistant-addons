# Home Assistant add-ons

Add this repository in Home Assistant: **Settings → Add-ons → Add-on store → ⋮ → Repositories**,
paste `https://github.com/brandonrwin/home-assistant-addons`, then install from the store.

| Add-on | |
|---|---|
| [Flubber printer agent](flubber_printer_agent/) | Sends the 3D printer's state, and its camera while someone is watching, to printer.flubber.lol |

Home Assistant builds each add-on from its `Dockerfile` on the HA host. To ship a change, bump
`version` in the add-on's `config.yaml`: HA offers the update.
