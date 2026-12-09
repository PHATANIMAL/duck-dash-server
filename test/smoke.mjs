// Node smoke test: two clients, lobby, seat pick, start, loaded->go, input relay, snapshot relay, guest reconnect, over.
import { Client } from 'colyseus.js';
process.env.RECONNECT_S = '8';
const { makeServer } = await import('../index.js');
const PORT = 25000 + (process.pid % 2000);
const game = await makeServer(PORT);
const url = `ws://127.0.0.1:${PORT}`;
const ok = (c, m) => { if (!c) { console.error('FAIL', m); process.exit(1); } console.log('ok', m); };
const wait = (room, type, pred = () => true, ms = 5000) => new Promise((res, rej) => { const t = setTimeout(() => rej(new Error('timeout ' + type)), ms); const off = room.onMessage(type, m => { if (pred(m)) { clearTimeout(t); off(); res(m); } }); });
const A = new Client(url), B = new Client(url);
const ra = await A.create('duckdash', { locals: 1, names: ['Kev'], v: 1 });
ok(/^[A-Z2-9]{4}$/.test(ra.roomId), 'room code ' + ra.roomId);
for (const t of ['lobby', 'hello', 's', 'in', 'go', 'start', 'away', 'abort', 'pong', 'err']) { ra.onMessage(t, () => {}); }
const lobB = new Promise(r => { /* placeholder */ r(); });
const rb = await B.joinById(ra.roomId, { locals: 2, names: ['P2', 'P3'], v: 1 });
for (const t of ['lobby', 'hello', 's', 'in', 'go', 'start', 'away', 'abort', 'over', 'pong', 'err']) { rb.onMessage(t, () => {}); }
let lob = await wait(ra, 'lobby', m => m.players.length === 2 && m.players[1].locals.length === 2);
ok(lob.players[0].locals[0].team === 0 && lob.players[1].locals[0].team === 1 && lob.players[1].locals[1].team === 2, 'new players get rival carts');
rb.send('pick', { k: 1, team: 0, seat: 1 });
lob = await wait(ra, 'lobby', m => m.players[1].locals[1].team === 0);
ok(lob.players[1].locals[1].seat === 1, 'couch player 2 took gunner seat on host cart');
rb.send('pick', { k: 0, team: 0, seat: 0 });
await wait(rb, 'err'); ok(true, 'taken seat rejected');
ra.send('settings', { map: 2, laps: 1, teamSize: 3 });
lob = await wait(rb, 'lobby', m => m.settings.map === 2 && m.settings.teamSize === 3); ok(true, 'host settings relayed');
rb.send('settings', { map: 3 }); await new Promise(r => setTimeout(r, 150));
ra.send('start');
const st = await wait(rb, 'start'); ok(st.humans.length === 3 && st.settings.map === 2 && st.seed > 0, 'start message with 3 humans');
ra.send('loaded', { raceId: st.raceId }); rb.send('loaded', { raceId: st.raceId });
await wait(ra, 'go'); ok(true, 'go after both loaded');
rb.send('in', { q: 5, i: [{ steer: 1 }, { fire: 1 }] });
const inp = await wait(ra, 'in'); ok(inp.sid === rb.sessionId && inp.i.length === 2 && inp.q === 5, 'guest input relayed to host');
ra.send('s', { t: 1.5, v: [[1, 2, 3]] });
const sn = await wait(rb, 's'); ok(sn.t === 1.5, 'host snapshot relayed to guest');
// guest drops (not consented) and reconnects with its token
const token = rb.reconnectionToken; rb.connection.close(3001, 'drop');   // abnormal close -> allowReconnection
const aw = await wait(ra, 'away', m => m.away); ok(aw.sid === rb.sessionId, 'host told guest is away');
const C = new Client(url); const rb2 = await C.reconnect(token);
const re = await new Promise((res, rej) => { const t = setTimeout(() => rej(new Error('no rejoin start')), 4000); rb2.onMessage('start', m => { clearTimeout(t); res(m); }); for (const x of ['lobby', 'hello', 's', 'away', 'go', 'over', 'abort']) rb2.onMessage(x, () => {}); rb2.send('sync'); });
ok(re.rejoin && re.raceId === st.raceId, 'guest reconnected into the running race');
ra.send('s', { t: 2.5 }); const sn2 = await wait(rb2, 's'); ok(sn2.t === 2.5, 'snapshots flow after reconnect');
const lobP = wait(rb2, 'lobby', m => m.phase === 'lobby'), ovP = wait(rb2, 'over');
ra.send('over', { results: { winner: 'Red' } });
const ov = await ovP; ok(ov.results.winner === 'Red', 'results relayed');
await lobP; ok(true, 'back to lobby');
// host leaves -> guest becomes host
const hoP = wait(rb2, 'lobby', m => m.host === rb2.sessionId); await ra.leave(true);
await hoP; ok(true, 'host handed over');
await rb2.leave(true);
await game.gracefullyShutdown(false).catch(() => {});
console.log('ALL OK'); process.exit(0);
