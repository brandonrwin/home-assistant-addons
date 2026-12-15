// The target: the site this agent feeds, e.g. printer.flubber.lol. The site says where its relay
// is in /.well-known/flubber-printer.json: { "relay": "wss://.../agent" }. The site is on a host
// that can't take WebSockets (Vercel), so the relay lives elsewhere and the site names it.

export const WELL_KNOWN = "/.well-known/flubber-printer.json";

/** "printer.flubber.lol" or "https://printer.flubber.lol/" → the well-known URL. */
export function wellKnownUrl(target, allowInsecure = false) {
  let t = String(target || "").trim();
  if (!t) throw new Error("target is empty");
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(t)) t = `https://${t}`;
  let u;
  try { u = new URL(t); } catch { throw new Error(`target: not a host name or URL: "${target}"`); }
  if (u.protocol !== "https:" && !(allowInsecure && u.protocol === "http:"))
    throw new Error(`target must be https (got ${u.protocol}//)`);
  return new URL(WELL_KNOWN, u.origin).href;
}

/** The relay's agent WebSocket URL, as the target site publishes it. */
export async function resolveRelay({ target, allowInsecure = false, fetchImpl = globalThis.fetch, timeout = 10_000 }) {
  const url = wellKnownUrl(target, allowInsecure);
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeout), redirect: "follow", headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  let body;
  try { body = await res.json(); } catch { throw new Error(`${url}: not JSON`); }
  const relay = body?.relay;
  if (typeof relay !== "string" || !(/^wss:\/\//.test(relay) || (allowInsecure && /^ws:\/\//.test(relay))))
    throw new Error(`${url}: no wss:// "relay" in it`);
  return relay;
}
