// Newfoundland Rails relay: passes messages between a game's host and its guests over WebSockets.
// The host's browser still runs the rules; this only forwards. One Durable Object per game code.
//
//   wss://<worker>/room/<CODE>?role=host&key=<secret>   the host (one per code; same key may take over after a reload)
//   wss://<worker>/room/<CODE>?role=guest               a guest
//
// To the host:  {"t":"ready"}  {"t":"open","c":id}  {"t":"m","c":id,"d":"<guest's text>"}  {"t":"close","c":id}
// From the host: {"c":id,"d":"<text for that guest>"}  {"t":"kick","c":id}
// To a guest: {"t":"ready"} once the host is there, then the host's text as sent.
// Close codes: 4001 code taken by another host, 4002 host left, 4003 host replaced, 4004 no game with that code.
import { DurableObject } from "cloudflare:workers";

const CODE = /^[A-Z2-9]{5}$/;
const MAX = 512 * 1024;

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const m = url.pathname.match(/^\/room\/([^/]+)$/);
    if (!m || !CODE.test(m[1])) return new Response("Newfoundland Rails relay", { status: m ? 400 : 200 });
    if (req.headers.get("Upgrade") !== "websocket") return new Response("Expected a WebSocket", { status: 426 });
    const allowed = (env.ALLOWED_ORIGINS || "").split(",").map(s => s.trim()).filter(Boolean);
    const origin = req.headers.get("Origin") || "";
    if (allowed.length && !allowed.some(a => origin === a || (a.endsWith(":*") && origin.startsWith(a.slice(0, -1))))) return new Response("Origin not allowed", { status: 403 });
    return env.ROOMS.get(env.ROOMS.idFromName(m[1])).fetch(req);
  },
};

export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    // Keepalive pings are answered without waking the room.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  async fetch(req) {
    const url = new URL(req.url);
    const role = url.searchParams.get("role");
    const [client, server] = Object.values(new WebSocketPair());
    const hosts = this.ctx.getWebSockets("host");
    if (role === "host") {
      const key = (url.searchParams.get("key") || "").slice(0, 100);
      if (key.length < 16) return reject(server, client, 4001, "missing key");
      const old = hosts[0];
      if (old && old.deserializeAttachment()?.key !== key) return reject(server, client, 4001, "code in use");
      if (old) { old.serializeAttachment({ role: "host", key, replaced: true }); safeClose(old, 4003, "replaced"); this.dropGuests(); }
      this.ctx.acceptWebSocket(server, ["host"]);
      server.serializeAttachment({ role: "host", key });
      server.send('{"t":"ready"}');
    } else if (role === "guest") {
      const host = this.liveHost();
      if (!host) return reject(server, client, 4004, "no game");
      const id = crypto.randomUUID().slice(0, 8);
      this.ctx.acceptWebSocket(server, ["guest", "g:" + id]);
      server.serializeAttachment({ role: "guest", id });
      server.send('{"t":"ready"}');
      host.send(JSON.stringify({ t: "open", c: id }));
    } else return new Response("role must be host or guest", { status: 400 });
    return new Response(null, { status: 101, webSocket: client });
  }

  liveHost() { return this.ctx.getWebSockets("host").find(w => !w.deserializeAttachment()?.replaced && w.readyState === 1); }

  dropGuests() { for (const g of this.ctx.getWebSockets("guest")) safeClose(g, 4002, "host left"); }

  webSocketMessage(ws, msg) {
    if (typeof msg !== "string" || msg.length > MAX || msg === "ping") return;
    const a = ws.deserializeAttachment() || {};
    if (a.role === "guest") {
      this.liveHost()?.send(JSON.stringify({ t: "m", c: a.id, d: msg }));
    } else if (a.role === "host" && !a.replaced) {
      let m; try { m = JSON.parse(msg); } catch { return; }
      if (typeof m?.c !== "string") return;
      const g = this.ctx.getWebSockets("g:" + m.c)[0];
      if (!g) return;
      if (m.t === "kick") safeClose(g, 4000, "kicked");
      else if (typeof m.d === "string") g.send(m.d);
    }
  }

  webSocketClose(ws, code, reason) { this.gone(ws); safeClose(ws, 1000, "bye"); }
  webSocketError(ws) { this.gone(ws); }

  gone(ws) {
    const a = ws.deserializeAttachment() || {};
    if (a.role === "guest") this.liveHost()?.send(JSON.stringify({ t: "close", c: a.id }));
    else if (a.role === "host" && !a.replaced) this.dropGuests();
  }
}

function reject(server, client, code, reason) {
  server.accept(); server.close(code, reason);
  return new Response(null, { status: 101, webSocket: client });
}
function safeClose(ws, code, reason) { try { ws.close(code, reason); } catch {} }
