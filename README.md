# Duck Dash server

Online rooms for **Duck Dash** (the duck kart game, repo `PHATANIMAL/rocket-race`). Colyseus 0.16, the same toolkit and
room-code style as Dobee Lobee's server, so it can later move into the shared OG multiplayer kit.

- `GET /healthz` → `{ ok: true, game: "duck-dash", proto, rooms, made, up }`
- Room name `duckdash`. Room id = 4-letter code (no I / O / 0 / 1). Up to 6 devices, up to 4 couch (split-screen) players per device.
- Origins allowed by default: `https://og-preview-games.onrender.com`, `https://og-preview-site.onrender.com`,
  `https://ogdimension.com` (+www, http), `http://localhost:*`, `http://127.0.0.1:*`, and `null` (a file:// page or a sandboxed iframe).
  Override with `ALLOWED_ORIGINS` (comma separated).
- Env: `PORT`, `ALLOWED_ORIGINS`, `RECONNECT_S` (default 30), `LOAD_WAIT_MS` (default 25000).

## Architecture: host-authoritative relay

The room creator's browser (the host) runs the real race: three.js + cannon-es physics, bots, rockets. The server owns the
lobby (code, carts, seats, map, laps, host) and relays:

| message | from → to | what |
|---|---|---|
| `pick {k, team, seat}` | any → server | move couch player k to a cart seat (0 driver, 1/2 gunner); taken seats are refused |
| `locals {n, names}` | any → server | how many split-screen players this device brings |
| `settings {map, teamSize, laps}` | host → server | race settings |
| `start` | host → all | `{raceId, seed, settings, humans:[{sid,k,name,team,seat}], host}` |
| `loaded {raceId}` | any → server | when every device has built the race (or 25 s pass) the server sends `go` |
| `in {q, i:[...]}` | guest → host | inputs per couch player, ~30/s (flood-capped at 75/s) |
| `s {...}` | host → guests | 20 Hz snapshot + events |
| `over {results}` | host → guests | results; the room returns to the lobby |
| `sync` | any → server | resend lobby (+ `start` with `rejoin`) after a reconnect |

Why not a server-side simulation: the race sim is built into the three.js scene graph (procedural terrain meshes, raycast
vehicles, animated GLB ducks, FX), and a free Render instance (0.1 CPU) can't step five raycast-vehicle carts on heightfield
terrain at 60 Hz per room. Tradeoffs: the host has zero latency (guests see ~100 ms interpolation + their ping), a modded host
could cheat, and if the host drops for more than 30 s the race ends and the room goes back to the lobby (the next device
becomes host). A guest that drops gets 30 s to reconnect into the running race; meanwhile a bot drives its seat.

Bandwidth: a snapshot is ~1.5-2.5 KB → ~30-50 KB/s per guest.

## Hosting

`render.yaml`: free web service in Virginia (`npm ci --omit=dev`, `node index.js`, health check `/healthz`). Free services
sleep after 15 idle minutes; the game shows "Waking the game server…" and polls `/healthz` (up to ~70 s).

## Test

`npm install && npm test` (Node smoke test: two clients, seats, start, go, input + snapshot relay, reconnect, results, host handover).

The game repo keeps an identical copy in `rocket-race/server/` for its browser tests.
