// Duck Dash online server: Colyseus 0.16 rooms with 4-letter codes (same toolkit and room-code style as Dobee Lobee).
//
// Architecture: HOST-AUTHORITATIVE RELAY. The room creator's browser (the host) runs the real race (three.js + cannon-es
// physics, bots, rockets). The server owns the lobby (code, teams, seats, map, laps, who is host), forwards guests' inputs to
// the host, and relays the host's 20 Hz snapshots + events to the guests, who draw the race from those snapshots (interpolated).
// Why not a server-side sim: the race sim is wired into the three.js scene graph (procedural terrain meshes, raycast vehicles,
// GLB ducks, FX) and a free Render instance (0.1 CPU) cannot step five raycast-vehicle carts on heightfield terrain at 60 Hz per
// room. Tradeoffs are documented in README.md (host advantage / host can cheat / race pauses if the host drops).
import http from 'node:http';
import { Server, Room, matchMaker } from '@colyseus/core';
import { WebSocketTransport } from '@colyseus/ws-transport';

const PORT = +(process.env.PORT || 2567);
export const DEFAULT_ORIGINS = 'https://og-preview-games.onrender.com,https://og-preview-site.onrender.com,https://ogdimension.com,https://www.ogdimension.com,http://ogdimension.com,http://localhost,http://127.0.0.1,null';
const ORIGINS = (process.env.ALLOWED_ORIGINS || DEFAULT_ORIGINS).split(',').map(s => s.trim()).filter(Boolean);
// 'null' = a page opened from a file (file://) or a sandboxed iframe without allow-same-origin; a missing Origin = a non-browser client (tests, curl)
export const originOk = o => !o || ORIGINS.some(a => o === a || o.startsWith(a + ':') || o.startsWith(a + '/'));
const MAX_CLIENTS = 6, MAX_LOCALS = 4, CARTS = 5, MAPS_N = 4, PROTO = 1;
const RECONNECT_S = +(process.env.RECONNECT_S || 30), LOAD_WAIT_MS = +(process.env.LOAD_WAIT_MS || 25000);
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no I/O/0/1
const codes = new Set(); let roomsMade = 0;
const newCode = () => { for (let n = 0; n < 400; n++) { let c = ''; for (let i = 0; i < 4; i++) c += CODE_CHARS[Math.random() * CODE_CHARS.length | 0]; if (!codes.has(c)) { codes.add(c); return c; } } return null; };
const clean = (s, d = 'Duck', n = 12) => String(s || '').replace(/[^\p{L}\p{N} _.-]/gu, '').trim().slice(0, n) || d;
const int = (v, lo, hi, d) => { v = Math.round(+v); return Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : d; };
const DUCK_NAMES = ['Quackers', 'Puddles', 'Waddles', 'Ducky', 'Bill', 'Feathers', 'Nugget', 'Pickles'];

export class DuckDashRoom extends Room {
  maxClients = MAX_CLIENTS;
  onAuth(client, options, ctx) {
    const h = ctx?.headers; const origin = h && (typeof h.get === 'function' ? h.get('origin') : h.origin);
    if (!originOk(origin)) throw new Error('origin not allowed');
    if (options && options.v && +options.v !== PROTO) throw new Error('version mismatch: reload the game');
    return true;
  }
  onCreate(options) {
    const code = newCode(); if (!code) throw new Error('no free room code'); this.roomId = code; this.code = code; roomsMade++;
    this.autoDispose = true; this.phase = 'lobby'; this.players = new Map(); this.raceId = 0; this.hostSid = null;
    this.settings = { map: int(options?.map, 0, MAPS_N - 1, 0), teamSize: options?.teamSize === 3 ? 3 : 2, laps: int(options?.laps, 1, 5, 2) };
    this.setMetadata({ code, phase: 'lobby' });
    this.onMessage('pick', (c, m) => this.onPick(c, m));
    this.onMessage('locals', (c, m) => this.onLocals(c, m));
    this.onMessage('name', (c, m) => { const p = this.players.get(c.sessionId); if (!p) return; const L = p.locals.find(l => l.k === int(m?.k, 0, 3, 0)); if (L) L.name = clean(m?.name, L.name); this.sendLobby(); });
    this.onMessage('settings', (c, m) => this.onSettings(c, m));
    this.onMessage('start', c => this.onStart(c));
    this.onMessage('loaded', (c, m) => this.onLoaded(c, m));
    this.onMessage('in', (c, m) => this.onInput(c, m));
    this.onMessage('s', (c, m) => { if (c.sessionId !== this.hostSid || this.phase !== 'race' || !m || typeof m !== 'object') return; this.lastSnapAt = Date.now(); this.broadcast('s', m, { except: c }); });
    this.onMessage('over', (c, m) => this.onOver(c, m));
    this.onMessage('lobby', c => { if (c.sessionId === this.hostSid && this.phase !== 'lobby') this.toLobby('host'); });
    this.onMessage('sync', c => { c.send('lobby', this.lobbyMsg()); if (this.phase === 'race' && this.startMsg) c.send('start', { ...this.startMsg, rejoin: true, go: !!this.goSent }); });
    this.onMessage('ping', (c, m) => c.send('pong', { t: m?.t }));
    console.log(`[room ${code}] created`);
  }
  onJoin(client, options) {
    const n = int(options?.locals, 1, MAX_LOCALS, 1); const names = Array.isArray(options?.names) ? options.names : [];
    const host = !this.hostSid; if (host) this.hostSid = client.sessionId;
    const p = { sid: client.sessionId, host, away: false, loaded: 0, locals: [], inN: 0, inT: 0 };
    this.players.set(client.sessionId, p);
    for (let k = 0; k < n; k++) this.addLocal(p, k, names[k]);
    console.log(`[room ${this.code}] join ${client.sessionId} x${n}${host ? ' (host)' : ''} (${this.players.size} devices)`);
    client.send('hello', { sid: client.sessionId, code: this.code, host, proto: PROTO });
    if (this.phase === 'race' && this.startMsg) { // late joiner: watches this race, plays the next one
      client.send('start', { ...this.startMsg, spectator: true, go: !!this.goSent });
    }
    this.sendLobby();
  }
  async onLeave(client, consented) {
    const p = this.players.get(client.sessionId); if (!p) return;
    if (!consented && this.phase === 'race') {
      p.away = true; const back = this.allowReconnection(client, RECONNECT_S); // register first: a fast client may reconnect before the broadcast below
      this.broadcast('away', { sid: p.sid, away: true }); this.sendLobby();
      try {
        await back;
        p.away = false; console.log(`[room ${this.code}] ${p.sid} reconnected`);
        this.broadcast('away', { sid: p.sid, away: false }); this.sendLobby();
        return; // the client asks for 'sync' once its handlers are attached (a message sent right now could beat them)
      } catch { /* timed out */ }
    }
    this.players.delete(client.sessionId);
    console.log(`[room ${this.code}] leave ${client.sessionId} (${this.players.size} devices)`);
    if (p.sid === this.hostSid) {
      const next = [...this.players.values()][0]; this.hostSid = next ? next.sid : null; if (next) next.host = true;
      if (this.phase !== 'lobby') this.toLobby('hostLeft'); // v1: the race lives in the host's browser, so it ends with the host
    } else if (this.phase === 'race') this.broadcast('away', { sid: p.sid, away: true, gone: true });
    this.sendLobby();
  }
  onDispose() { codes.delete(this.code); console.log(`[room ${this.code}] disposed`); }

  // ---------------- lobby: teams + seats ----------------
  seatsPerCart() { return this.settings.teamSize; }
  allLocals() { const a = []; for (const p of this.players.values()) for (const l of p.locals) a.push({ p, l }); return a; }
  taken(team, seat, except) { return this.allLocals().some(({ l }) => l !== except && l.team === team && l.seat === seat); }
  freeSeat(prefRival = true) {
    const S = this.seatsPerCart(), used = new Set(this.allLocals().filter(({ l }) => l.team >= 0).map(({ l }) => l.team));
    if (prefRival) for (let t = 0; t < CARTS; t++) if (!used.has(t)) return { team: t, seat: 0 };   // a new player gets their own cart (rival)
    for (let t = 0; t < CARTS; t++) for (let s = 0; s < S; s++) if (!this.taken(t, s)) return { team: t, seat: s };
    return { team: -1, seat: 0 };   // every seat is full: spectate
  }
  addLocal(p, k, name) { const f = this.freeSeat(); p.locals.push({ k, name: clean(name, k ? `${DUCK_NAMES[(this.allLocals().length) % DUCK_NAMES.length]}` : 'Duck'), team: f.team, seat: f.seat }); }
  onLocals(c, m) {
    const p = this.players.get(c.sessionId); if (!p || this.phase !== 'lobby') return;
    const n = int(m?.n, 1, MAX_LOCALS, 1); const names = Array.isArray(m?.names) ? m.names : [];
    while (p.locals.length > n) p.locals.pop();
    while (p.locals.length < n) this.addLocal(p, p.locals.length, names[p.locals.length]);
    p.locals.forEach((l, k) => { if (names[k]) l.name = clean(names[k], l.name); });
    this.sendLobby();
  }
  onPick(c, m) {
    const p = this.players.get(c.sessionId); if (!p || this.phase !== 'lobby') return;
    const L = p.locals.find(l => l.k === int(m?.k, 0, 3, 0)); if (!L) return;
    const team = int(m?.team, -1, CARTS - 1, -1), seat = int(m?.seat, 0, this.seatsPerCart() - 1, 0);
    if (team >= 0 && this.taken(team, seat, L)) { c.send('err', { msg: 'That seat is taken' }); this.sendLobby(); return; }
    L.team = team; L.seat = seat; this.sendLobby();
  }
  onSettings(c, m) {
    if (c.sessionId !== this.hostSid || this.phase !== 'lobby' || !m) return;
    if (m.map !== undefined) this.settings.map = int(m.map, 0, MAPS_N - 1, this.settings.map);
    if (m.laps !== undefined) this.settings.laps = int(m.laps, 1, 5, this.settings.laps);
    if (m.teamSize === 2 || m.teamSize === 3) {
      this.settings.teamSize = m.teamSize;
      // a 3-seat trike -> 2-seat quad drops gunner 2: move anyone in a seat that no longer exists to a free seat
      for (const { l } of this.allLocals()) if (l.seat >= m.teamSize) { l.team = -1; const f = this.freeSeat(false); l.team = f.team; l.seat = f.seat; }
    }
    this.sendLobby();
  }
  lobbyMsg() {
    return { code: this.code, phase: this.phase, host: this.hostSid, raceId: this.raceId, settings: this.settings,
      players: [...this.players.values()].map(p => ({ sid: p.sid, host: p.sid === this.hostSid, away: p.away, locals: p.locals.map(l => ({ ...l })) })) };
  }
  sendLobby() { this.setMetadata({ code: this.code, phase: this.phase }); this.broadcast('lobby', this.lobbyMsg()); }

  // ---------------- race ----------------
  onStart(c) {
    if (c.sessionId !== this.hostSid || this.phase !== 'lobby') return;
    const humans = this.allLocals().filter(({ l }) => l.team >= 0).map(({ p, l }) => ({ sid: p.sid, k: l.k, name: l.name, team: l.team, seat: l.seat }));
    this.raceId++; this.phase = 'race'; this.goSent = false;
    for (const p of this.players.values()) p.loaded = 0;
    this.startMsg = { raceId: this.raceId, seed: (Math.random() * 0xffff | 0) + 1, settings: { ...this.settings }, humans, host: this.hostSid };
    this.lock(); this.broadcast('start', this.startMsg); this.sendLobby();
    clearTimeout(this.loadTo); this.loadTo = setTimeout(() => this.sendGo('timeout'), LOAD_WAIT_MS);
    console.log(`[room ${this.code}] race ${this.raceId} map ${this.settings.map} humans ${humans.length}`);
  }
  onLoaded(c, m) {
    const p = this.players.get(c.sessionId); if (!p || this.phase !== 'race' || +m?.raceId !== this.raceId) return;
    p.loaded = this.raceId;
    if ([...this.players.values()].every(q => q.away || q.loaded === this.raceId)) this.sendGo('all');
  }
  sendGo(why) { if (this.phase !== 'race' || this.goSent) return; this.goSent = true; clearTimeout(this.loadTo); this.broadcast('go', { raceId: this.raceId, why }); }
  onInput(c, m) {
    if (this.phase !== 'race' || !m || !Array.isArray(m.i) || c.sessionId === this.hostSid) return;
    const p = this.players.get(c.sessionId); if (!p) return;
    const now = Date.now(); if (now - p.inT > 1000) { p.inT = now; p.inN = 0; } if (++p.inN > 75) return; // flood guard (clients send 30/s)
    const host = this.clients.find(x => x.sessionId === this.hostSid); if (host) host.send('in', { sid: c.sessionId, q: m.q | 0, i: m.i.slice(0, MAX_LOCALS) });
  }
  onOver(c, m) { if (c.sessionId !== this.hostSid || this.phase !== 'race') return; this.broadcast('over', { raceId: this.raceId, results: m?.results || null }, { except: c }); this.toLobby('over'); }
  toLobby(why) { clearTimeout(this.loadTo); this.phase = 'lobby'; this.startMsg = null; this.unlock(); if (why !== 'over') this.broadcast('abort', { why }); this.sendLobby(); }
}

export function makeServer(port = PORT) {
  const server = http.createServer((req, res) => {
    const origin = req.headers.origin;
    const cors = { 'Access-Control-Allow-Origin': originOk(origin) && origin ? origin : ORIGINS[0], 'Vary': 'Origin', 'Cache-Control': 'no-store' };
    if (req.url === '/healthz' || req.url === '/' || req.url.startsWith('/healthz?')) {
      res.writeHead(200, { 'Content-Type': 'application/json', ...cors }); res.end(JSON.stringify({ ok: true, game: 'duck-dash', proto: PROTO, rooms: codes.size, made: roomsMade, up: Math.round(process.uptime()) })); return;
    }
    res.writeHead(404, cors); res.end('not found');
  });
  matchMaker.controller.getCorsHeaders = req => { const o = req.headers?.origin; return { 'Access-Control-Allow-Origin': originOk(o) && o ? o : ORIGINS[0], 'Vary': 'Origin' }; };
  const game = new Server({ transport: new WebSocketTransport({ server, pingInterval: 5000, pingMaxRetries: 4 }) });
  game.define('duckdash', DuckDashRoom);
  return game.listen(port, '0.0.0.0').then(() => { console.log(`Duck Dash server on :${port} (origins: ${ORIGINS.join(' ')})`); return game; });
}
if (import.meta.url === `file://${process.argv[1]}`) makeServer();
