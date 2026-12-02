# Banana Blitz — System Architecture

## 1. Overview

Banana Blitz is a multiplayer puzzle race in the browser. Players sign in (as a guest or with an account), create or join a game with an invite code, and race to solve puzzles from the external Banana API. The first correct answer scores, and faster answers score more.

| Part | Technology | Job |
|---|---|---|
| Frontend | Next.js 16, React 19, Tailwind 4 | UI, calls the REST API, listens to Socket.IO events |
| Backend | Node.js, Express 5, TypeScript | REST API, game rules, authentication, Socket.IO server |
| Database | PostgreSQL 17 (Docker) via Prisma 6 | users, sessions, games, puzzles, guesses, puzzle bank |
| External API | Banana API (`marcconrad.com/uob/banana`) | puzzle image link and its solution |
| Image host | `www.sanfoh.com` (third party) | the puzzle images, loaded straight by the browser |
| Email | Nodemailer (SMTP, or an Ethereal test inbox in dev) | verification and password reset codes |

```
 Browser (Next.js)                     Backend (Express + Socket.IO, one Node process)         PostgreSQL
 ─────────────────                     ────────────────────────────────────────────────         ──────────
  fetch ── REST /api/v1/* ──────────▶  loadUser → requireAuth → routes → controller → service ─▶ Prisma
   (cookie bb_session)                                                        │
                                                             publishes        ▼
                                                        ┌────────── game event bus
                                                        ▼
  socket ── WebSocket (same cookie) ─▶ io.use(auth) → rooms game:<id>  (subscribes to the bus)
   ◀── game:* events (push) ────────
                                       puzzle source ── HTTPS ──▶ Banana API
                                             └── fallback ──▶ puzzle bank (CachedPuzzle table)
  <img> ── HTTPS ─────────────────────────────────────────────▶ image host (sanfoh.com)
                                       mailer ── SMTP ──▶ mail server
```

## 2. Architecture style

### What it is
- **Distributed, client-server, three tiers.** Presentation (Next.js in the browser), application (the Node server) and data (PostgreSQL) are separate processes talking over the network, plus three outside systems: the Banana API, the image host and a mail server.
- **The backend is a modular monolith built from domain services.** Each module owns one part of the domain and is layered the same way:

| Module (service) | Owns | Public entry point |
|---|---|---|
| `auth` | users, sessions, passwords, email codes | `authService`, `loadUser` / `requireAuth` middleware |
| `game` | games, players, puzzles, answers, host controls, race rules | `gameService`, publishes game events |
| `players` | leaderboard and stats (read only) | `playersService` |
| `banana` | where puzzles come from: Banana API + puzzle bank | `puzzleBankService.getPuzzle()` |
| `socket` | real-time delivery to browsers | subscribes to game events |

- This is the shape of a **service-based architecture** (coarse-grained domain services sharing one database), run as **one deployable unit** instead of one process per service.

### The rules the code follows
1. **routes → controller → service → Prisma.** Routes map URLs, controllers handle HTTP (status codes, request and response), services hold the rules.
2. **Only services touch the database** (plus the health check in `app.ts`). The socket layer asks `gameService.assertCanWatch()` instead of querying Prisma itself.
3. **The game module doesn't know about sockets.** Controllers publish domain events (`answer.submitted`, `player.kicked`...) on the event bus (`events/game-events.ts`); `socket/socket.ts` subscribes and turns them into Socket.IO messages. Dependencies point one way: socket → game, never game → socket.
4. **External systems sit behind one service each.** Only `banana/` calls the Banana API and only `auth/mailer.ts` sends email, so a change in either touches one file.
5. **The database is the source of truth; events are notifications.** A missed event is fixed by reloading from REST.

### Why a modular monolith, not separate services
- **One transaction for scoring.** Answering a puzzle updates the puzzle, the player's score, the session and maybe ends the game, in one serializable transaction. Split across services, that becomes a distributed transaction (sagas, compensations) for no gain at this size.
- **Small team, small load.** One developer, a few players per game. Separate services would mean several deployments, network calls between them, service discovery and distributed logging.
- **The seams are already there.** Each module has its own routes and one service object, talks to the others only through those, and the game → socket link is an event bus. Splitting later is a deployment change more than a rewrite.

### Alternatives considered
| Style | Gain | Why not here |
|---|---|---|
| **Microservices** (one per module, own database each) | scale and deploy parts on their own, team independence | distributed transactions for scoring, much more infrastructure, no load that needs it |
| **Service-based, deployed separately** (e.g. `auth` service + `game` service, shared DB) | auth could be reused by other apps and deployed alone | two deployments and a network hop on every request for one developer's project; the shared database still couples them |
| **Serverless functions** | no servers to run, pay per request | Socket.IO needs long-lived connections; serializable transactions with retries are awkward across cold starts |
| **Unstructured monolith** (logic in route handlers) | least code at first | hard to test, every feature touches everything; this is what the module structure avoids |

### How it would split, if it had to
1. `auth` first: it has the clearest boundary (cookie in, user out). The game would call it over HTTP or check a signed token.
2. Replace the in-process event bus with a message broker (Redis pub/sub, RabbitMQ) so a separate socket server can subscribe.
3. Socket.IO Redis adapter so several socket servers share rooms, and move the rate limiter and circuit breaker state to Redis.

## 3. Backend structure

```
backend/src
  app.ts              Express app: CORS (credentials), JSON limit, loadUser, routes, 404 + error handler
  server.ts           HTTP server, Socket.IO, DB connect, graceful shutdown
  config/             Prisma client, DB connection check
  events/
    game-events.ts    in-process event bus (publish / subscribe), typed game events
  modules/
    auth/             guest/register/login/logout/me, email verification, password reset, scrypt, cookie middleware, mailer
    game/             sessions, invite codes, join, kick, puzzles, answers, skip, race rules (DIFFICULTY_SETTINGS)
    players/          leaderboard, player stats
    banana/           BananaApiService (fetch + validate), PuzzleBankService (fallback + circuit breaker)
  socket/socket.ts    socket auth, rooms, player list; subscribes to game events
scripts/
  fill-puzzle-bank.ts fills the puzzle bank in advance
```

Controllers turn service error codes (e.g. `NOT_A_PLAYER`) into HTTP status codes.

## 4. Data model (Prisma)

| Model | Purpose |
|---|---|
| `User` | display name, optional email + scrypt hash, `isGuest`, `role`, email verification and password reset code fields (hashes only) |
| `AuthSession` | **SHA-256 of** the session token, expiry. Logout and password reset delete rows |
| `GameSession` | status, difficulty, puzzlesPerGame, total score, host (`userId`), `inviteCode` (unique), `kickedUserIds` |
| `SessionPlayer` | membership + personal score per game, `@@unique([gameSessionId, userId])` |
| `Puzzle` | image URL, **solution (never sent to the browser)**, per-player max guesses, expiry, `fromCache` |
| `PuzzleAttempt` | every guess, who made it, whether it was right |
| `CachedPuzzle` | the puzzle bank: every puzzle the Banana API sent, one row per image, how often it was served |

## 5. Main flows

**Sign in:** `POST /auth/guest` or `/auth/login`. The server creates a random token and stores its hash. The token goes back in an `httpOnly`, `SameSite=Lax` cookie, and every request and the socket handshake send it automatically.

**Play:**
1. Create a game with a difficulty (`POST /game/sessions`). Friends join with the invite code (`POST /game/join`, or the link `/?invite=<code>`).
2. `POST /sessions/:id/puzzles` reuses the active puzzle or gets a new one from the puzzle source: the Banana API, or the puzzle bank if the API is down. The network call happens *outside* the database transaction, followed by a re-check inside it.
3. `POST /puzzles/:id/answer` runs in a **serializable transaction** with retry. It checks membership, time and this player's guess count. The first correct answer gets base points + speed bonus, and the session is completed if that was the last puzzle.
4. The controller publishes `answer.submitted` (and `game.finished` at the end); the socket layer sends `game:answer-updated`, `game:players`, `leaderboard:changed` and `game:finished`.

**Host controls:** `DELETE /sessions/:id/players/:userId` (kick) and `POST /sessions/:id/invite-code` (new code), host only (403 otherwise).

**Reconnect:** the game id is in the URL (`?game=`). A refresh reloads it. A socket reconnect rejoins the room and reloads the state from REST.

## 6. Event-driven design

Two layers of events:

| Domain event (event bus) | Published by | Socket.IO events sent |
|---|---|---|
| `puzzle.created` | create puzzle | `game:puzzle-updated` |
| `answer.submitted` | submit answer | `game:answer-updated`; if correct also `game:players`, `leaderboard:changed` (to everyone) |
| `puzzle.skipped` | skip | `game:puzzle-skipped` |
| `game.finished` | last puzzle ended | `game:finished` (final standings), `leaderboard:changed` |
| `player.joined` | join with invite code | `game:players` |
| `player.kicked` | kick | `game:kicked` (to that player only, then they leave the room), `game:players` |
| `invite.rotated` | new invite code | `game:invite-code` |

The socket layer also sends `game:joined`, `game:player-joined/left` and `game:player-count` for room membership.

The REST API changes the state and the events announce it. This keeps one write path, which is easy to test with supertest. A failing listener only logs: it can never fail the request that already saved the change.

## 7. Security summary

- Passwords: scrypt with a random salt, constant-time compare. Login errors are the same for an unknown email and a wrong password, and a dummy hash runs for unknown emails.
- Sessions: server-side, hashed tokens, httpOnly + SameSite cookies, real revocation on logout and password reset.
- Email and reset codes: hashed, short expiry, limited guesses (counted atomically), single use; reset never reveals whether an email exists.
- Authorization: `requireAuth` on all game and player routes; membership checks (403) on every game action and on socket room joins (stops IDOR); host checks (403) on kick and new code.
- Input validation at the trust boundary (names, emails, passwords, answers, difficulty, invite codes), 10kb JSON limit, rate limiting on credential endpoints and on joining.
- The Banana API response is validated (shape, number type, HTTPS image only). The solution never leaves the server, including for banked puzzles.
- Only display names and numbers are exposed in the leaderboard and stats, never emails.

See `TECHNICAL-DECISIONS.md` for the alternatives and `VIDEO-NOTES.md` for the four themes and the per-phase reasoning.
