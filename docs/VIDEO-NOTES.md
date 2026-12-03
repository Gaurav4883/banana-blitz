# Video notes

Notes for explaining my design choices in the video and to my tutor. These are notes to talk from, not a script to read out.
(Parts of the code were written with AI help from Claude. These notes are my explanation of how it works.)

- **Part 1** covers the four themes of the brief. Each one is set out as: what I built, why, the alternative I rejected, and the limitations.
- **Part 2** is the build log, phase by phase, with the details and test results behind Part 1.

Rough plan for 10 minutes: demo about 1.5 min, then about 2 min per theme. Open the file named in each point instead of describing it from memory.

# Part 1: The four themes

## 1. Version control

### What I built
- One Git repository on GitHub, a **pnpm workspace** with `backend/` and `frontend/` side by side.
- **One branch per feature** (`feature/player-identity`, `feature/race-mode`, `feature/password-reset`, `feature/host-controls`...). Each one is merged into `main` with a **pull request** and then **tagged** (`v0.1.0` to `v1.2.0`, see the README table).
- **Conventional Commits** (`feat(auth): ...`, `fix(frontend): ...`, `test: ...`), so `git log` reads as a change list.
- **CI on every pull request** (`.github/workflows/ci.yml`): the backend is type checked and its tests run against a real PostgreSQL service container; the frontend is linted and type checked. **Branch protection** on `main` means a PR can't be merged until CI is green.
- **PR template with a review checklist** (`.github/pull_request_template.md`): auth checks, input validation, no secrets sent to the browser, migrations, AI marking.
- **The database schema is versioned too.** Every schema change is a Prisma migration in `backend/prisma/migrations/`, committed with the feature that needs it, so checking out any tag gives code and database structure that match.
- **Dependencies are pinned** by `pnpm-lock.yaml`; CI installs with `--frozen-lockfile`, so it builds exactly what I built.
- **Code organised into components** that version cleanly: `routes -> controller -> service` per module (`auth`, `game`, `players`, `banana`), Socket.IO in `socket/`, the React UI in `components/`. A feature mostly touches its own module, so PRs stay small and conflicts are rare.
- **Architecture: a modular monolith made of domain services** (`docs/ARCHITECTURE.md` section 2). Only services touch the database, the game module talks to the socket layer only through an event bus, and each outside system (Banana API, email) sits behind one service. That is the shape of a service-based architecture, deployed as one unit.
- **AI help is traceable**: files have an `AI-assisted (Claude, Anthropic)` header, commits have a `Co-Authored-By: Claude` line.

### Why
- Feature branches keep `main` always working: half-finished work never breaks the demo.
- A PR is the place a change gets checked (CI + checklist) before it lands. CI catches what I forget, like a test I didn't re-run.
- Tags mark versions I can go back to and compare (`git diff v1.0.0 v1.2.0`).
- A monorepo means one PR can change the API and the UI that calls it together. They can't get out of step.
- Clear module boundaries are what make version control work for a team: two people working on `auth` and `game` touch different files. The architecture refactor (`refactor/event-bus`) is itself a PR whose tests prove behaviour didn't change.

### Alternatives I rejected
- **GitFlow** (`develop`, `release/*`, `hotfix/*` branches): built for teams shipping scheduled releases. Too much ceremony for one developer; feature branches off `main` are enough.
- **Committing straight to `main` without PRs**: fastest, but no CI gate and no record of why a change was made.
- **Two repositories** (frontend and backend apart): each could be versioned on its own, but every API change would need two coordinated releases.
- **Microservices / separately deployed services** (one repo and pipeline per service): independent releases and scaling, but scoring needs one transaction across game, players and puzzles, which would become a distributed transaction. Not worth it for one developer and a few players per game. The modules are the seams to split along later (`ARCHITECTURE.md`, "How it would split").
- **Squash merging**: a cleaner `main` history, but it loses the small commits inside a feature. I kept merge commits so each PR shows as a unit in the graph.

### Limitations
- I'm the only developer, so code review means me reviewing my own PRs against the checklist. GitHub doesn't let you approve your own PR, so "required approvals" is off.
- Much of the work was committed in a few long sessions (many commits on 2026-11-05) rather than spread over weeks.
- `v0.3.0` and `v0.4.0` point at the same commit: the leaderboard was finished on the race mode branch, so it had no merge of its own to tag.
- CI and branch protection were added near the end (`v1.0.1`), so the early PRs had no automated checks.

## 2. Event-driven programming

### What I built
- **Browser (DOM) events** drive the UI: React `onSubmit`, `onClick` and `onChange` handlers call the API and update state.
- **Socket.IO events** push changes to every player in a game room. Server to room: `game:players`, `game:puzzle-updated`, `game:answer-updated`, `game:puzzle-skipped`, `game:finished`, `game:invite-code`, `game:player-joined/left`, `game:player-count`. To one player: `game:kicked`. To everyone: `leaderboard:changed`. Client to server: `game:join`, `game:leave`.
- **Connection events**: `connect`, `disconnect` and `connect_error` drive the "Reconnecting..." banner, and every reconnect re-joins the room and reloads the game from REST (`game-lobby.tsx`).
- **Server side**: Node's event loop handles each HTTP request and socket message as an event. The `io.use()` middleware runs on each socket's handshake to check the session cookie. `disconnecting` updates who is online.
- **Pattern: REST changes the state, Socket.IO announces it.** For example, `submitAnswer` in `game.controller.ts` saves the answer in a transaction, then publishes `answer.submitted`.
- **An in-process event bus** (`events/game-events.ts`, Node's `EventEmitter`, publish / subscribe). The game controller publishes **domain events** in the past tense (`answer.submitted`, `player.kicked`, `invite.rotated`, `game.finished`...). `socket/socket.ts` subscribes and turns each one into Socket.IO events (`game:answer-updated`, `game:players`, `leaderboard:changed`...). The table is in `ARCHITECTURE.md` section 6.

### Why
- The game is a race: players must see a correct answer the moment it happens. Pushing an event is instant; waiting for the next poll is not.
- Keeping every change on REST gives **one write path**: validated, authorised and covered by the supertest tests. The socket side only reports what already happened.
- The event bus **decouples** "what happened" from "who needs to know". Before it, the controller imported the socket module and the socket module imported the game service: a two-way dependency. Now the game module depends only on the bus, and a new listener (an audit log, push notifications) needs no change to game code.
- A failing listener only logs. Telling browsers is best effort and must never fail the request that already saved the change (tested in `tests/game-events.test.ts`).
- Events are "fire and forget". The database is the source of truth, so a missed event is fixed by reloading from REST. That is what makes reconnect safe.
- Rooms (`game:<sessionId>`) mean an event only reaches the players of that game. Joining a room is checked against `SessionPlayer`, so non-players can't listen in.
- `leaderboard:changed` is only a "please refetch" ping. Clients ask REST for the numbers, so there is one source of truth and the messages stay small.

### Alternatives I rejected
- **Polling** (ask the server every second): simple, but slow to notice changes and lots of wasted requests.
- **Server-Sent Events**: one-way, server to browser. That would actually fit, because browsers send their changes over REST anyway. I picked Socket.IO for its rooms, automatic reconnect, and fallback to HTTP long-polling if WebSockets are blocked.
- **Raw WebSocket**: no rooms, reconnect or fallback; I would have to build them.
- **Sending game actions over the socket** (answers as socket messages): a little lower latency, but a second path to validate and secure, and harder to test.
- **Calling the socket functions straight from the controller** (how it was before the refactor): less code, but every controller knew about Socket.IO, and the two modules depended on each other.
- **A message broker** (Redis pub/sub, RabbitMQ) instead of the in-process bus: events would survive between processes and servers, but it's another service to run. The bus has the same publish / subscribe shape, so swapping it later only changes `game-events.ts`.

### Limitations
- Rooms live in one server's memory. Running two backend servers would need the Socket.IO Redis adapter.
- The event bus is in-process: events aren't stored, and a second server wouldn't see them. Listeners run after the response is decided, so if the server crashes in between, the browsers miss the event (they still get the right state on reload).
- The socket checks the cookie only at the handshake: after logout an open socket stays open until it disconnects.
- No event replay: events sent while you were offline are lost, and the page reloads from REST instead (Socket.IO's connection state recovery could replay them).
- The countdown timer is a display only. The server checks time on every action, so it can't be cheated, but the two can disagree by a second.

## 3. Interoperability

### What I built
- **Banana API** (someone else's service, `marcconrad.com/uob/banana`): my backend calls it over **HTTPS** with `fetch` and gets **JSON** back with a puzzle image URL and the solution (`banana.service.ts`).
  - It labels its JSON as `text/html`, so I read the body as text and parse it myself instead of trusting the header.
  - I check the shape (`question` is a string, `solution` a finite number) and that the image URL is HTTPS before using it.
  - 5 second timeout with `AbortController`, so a slow API can't hang a request.
  - The browser loads the puzzle **image** straight from the image server (`www.sanfoh.com`, not the API's host) with an `<img>` tag; the **solution** stays on my server.
  - **Puzzle bank fallback** (`puzzle-bank.service.ts`): every puzzle the API sends is also saved in a `CachedPuzzle` table. If the API fails, the game serves a saved puzzle this game hasn't had yet, labelled "Offline puzzle". A **circuit breaker** skips the API for 30 seconds after a failure, so players don't wait for a timeout on every puzzle. `pnpm --filter backend puzzles:fill` fills the bank in advance.
- **Browser and my backend**: a REST API with JSON. Every response has the same `{ success, message, data }` shape, and errors use proper HTTP status codes (400, 401, 403, 404, 409, 429). The frontend (port 3000) and backend (port 5000) are different origins, so **CORS** allows the frontend origin with credentials, so the cookie can be sent.
- **Real-time**: Socket.IO (WebSocket with an HTTP long-polling fallback) between the browser and Node.
- **Email**: SMTP through Nodemailer, to Gmail or any SMTP server, or an Ethereal test inbox in development.
- **Database**: PostgreSQL 17 in Docker, reached by Prisma over the PostgreSQL wire protocol. The same Docker image runs locally and in CI.
- Different languages and runtimes working together: TypeScript on Node, React in the browser, SQL in PostgreSQL, and the Banana API on someone else's server (PHP). JSON and HTTP are the common ground.

### Why
- Calling the Banana API **from the backend** keeps the solution secret (the browser never gets it) and avoids CORS problems with a server I don't control.
- I treat the API's response as **untrusted input**, because it's outside my control: its content type was already wrong, so its data could be too.
- JSON over HTTP is what every language can speak, so the frontend, the tests (supertest) and `curl` can all use the same API.
- A consistent response shape means the frontend has one `request()` function that handles every success and error the same way.
- A third-party service **will** go down at some point, and I can't fix it. Saving what it sends lets the game keep working on its own data. PostgreSQL was already there, keeps the bank across restarts, and one SQL query picks "the least used puzzle this game hasn't had".

### Alternatives I rejected
- **Calling the Banana API from the browser**: less code, but the solution would reach the browser (anyone could read it in DevTools) and it would depend on the provider's CORS settings.
- **GraphQL**: clients ask for exactly the fields they want. Useful with many different clients; for one frontend REST is simpler and easier to secure route by route.
- **SOAP / XML web services**: formal contracts (WSDL), but heavy, and the Banana API only offers JSON anyway.
- **gRPC**: fast binary calls between services, but browsers can't call it directly without a proxy.
- **Redis as the puzzle cache**: very fast, but one more service to run (locally and in CI), and by default it lives in memory, so the cache can be empty after a restart, which is exactly when the API might be down. The bank is read once per puzzle, so PostgreSQL is fast enough.
- **Retrying the API a few times** instead of a fallback: helps with a blip, but makes players wait longer when the API is really down.

### Limitations
- The puzzle bank only holds puzzles the API sent before. A long outage with a small bank runs out; then players see "no saved puzzles left" (503).
- The bank stores the image **link**, not the image. If the image server (`sanfoh.com`) is down too, banked puzzles can't show. Storing the image bytes would fix that, at the cost of a lot of database space.
- Banked puzzles repeat across games, so a regular player could remember answers. The least used puzzles are served first to spread them out.
- The circuit breaker state is in memory, per server process.
- The API's format is not versioned. If it changes, my validation turns that into a clean error, not a crash, but the game stops getting puzzles.
- The puzzle image comes from a third-party server, so its availability and privacy (it sees the player's IP) are outside my control.
- My own API has no machine-readable contract (OpenAPI); `docs/ARCHITECTURE.md` and the tests are the documentation.

## 4. Virtual identity

### What I built
- **Two kinds of identity**: a **guest** (just a display name) or an **account** (email + password). A guest can upgrade later and the **same** `User` row keeps their games.
- **Passwords** hashed with **scrypt** (random salt, built into Node). Login gives the same error for a wrong email or a wrong password, and runs a dummy hash for unknown emails so the timing is similar.
- **Sessions**: a random 32 byte token in a cookie `bb_session` that is `httpOnly`, `SameSite=Lax` and `Secure` in production. The database stores only **sha256(token)** with a 7 day expiry. Logout deletes the row, so the session is dead at once.
- **The same cookie** authenticates REST requests (`loadUser` / `requireAuth` middleware) and Socket.IO connections (`io.use()` on the handshake).
- **Email verification**: a 6 digit code (`crypto.randomInt`), only its hash stored, 15 minutes, 5 guesses, 1 resend a minute.
- **Password reset**: an emailed 6 digit code with the same protections. It never says whether the email has an account, a code works once, and a reset signs out every other session.
- **Authorization** on top of authentication: only players of a game can read or play it (403 `NOT_A_PLAYER`, stops IDOR); only the host can kick or make a new invite code (403 `NOT_HOST`); only verified accounts appear on the leaderboard.
- **Rate limiting** on login, register, guest, verification and reset (20 per 15 min per IP), and on joining with invite codes (30 per 15 min).

### Why
- Server-side sessions can be **revoked**: logout, password reset and "sign out everywhere" just delete rows.
- `httpOnly` means JavaScript, including an XSS attack, can't read the token. `SameSite=Lax` stops the cookie going with most cross-site requests (CSRF).
- Hashing tokens, codes and passwords means a database leak doesn't hand out working logins.
- Guests keep the game easy to start; accounts and verification are there for people who want to keep scores and rank.
- Not revealing which emails exist (login, reset) stops attackers building a list of real accounts.

### Alternatives I rejected
- **JWT**: no database lookup per request, but a JWT can't be revoked before it expires without a blocklist, which brings the database back.
- **Token in `localStorage`** sent in an `Authorization` header: any script on the page could read and steal it.
- **OAuth / "Sign in with Google"**: no passwords for me to store, and recovery handled by Google, but guests and people without a Google account would be left out. It would be a good second option next to email and password.
- **Magic links** instead of codes: one click, but the token ends up in URLs, browser history and logs, and email scanners can "click" it.
- **Account lockout** after failed logins: an attacker could lock other people out on purpose. Rate limiting by IP slows guessing without that risk.
- **Passkeys (WebAuthn)**: phishing resistant and no password at all. The strongest option, but more work, and not every player's device supports it.

### Limitations
- No second factor (2FA).
- CSRF protection relies on `SameSite=Lax` plus CORS, not a CSRF token.
- An open socket stays connected after logout until it drops (only the handshake is checked).
- The rate limiter is in memory: it resets on restart and isn't shared between servers (Redis would fix that).
- A kicked **guest** can come back as a new guest if they still have the current invite code (the host can make a new code).
- A 6 digit code hash could be brute forced offline if the database leaked. It expires in 15 minutes, and an HMAC with a server secret would fix it.

# Part 2: Build log

Phase by phase, as it was built. Some limits listed in early phases were fixed later; those are marked.

## Phase 1: Player identity

### What a player can do

- **Play as a guest**: enter a display name and that's it. A `User` row is created with `isGuest = true`.
- **Create an account**: email + password + display name.
- **Save progress**: a guest can add an email/password later. The **same** user row is upgraded, so their games stay linked to them.
- **Sign in / sign out**.

### How login works (request flow)

1. The browser sends `POST /api/v1/auth/login` with email + password.
2. The server finds the user by email and checks the password with scrypt.
3. The server creates a random 32-byte token and stores **sha256(token)** in the `AuthSession` table, with an expiry 7 days from now.
4. The raw token goes back in a cookie: `bb_session`, `httpOnly`, `sameSite=lax`, `secure` in production.
5. Every later request carries the cookie automatically. The `loadUser` middleware hashes it, looks it up and puts the user on `req.user`.
6. `requireAuth` blocks every `/api/v1/game/*` route with **401** if there is no user.
7. Socket.IO: the handshake is an HTTP request too, so the same cookie is checked in `io.use()`. Without a valid session, the socket is refused.

### Why these choices (and the alternatives)

| Decision                                                | Why                                                                                                             | Alternative I considered                                                                                                            |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Server-side sessions in a DB table                      | Logout really kills the session (row deleted). Easy to revoke all sessions for a user.                          | **JWT**: stateless and no DB lookup, but you can't revoke one before it expires without a blocklist, which means adding state back. |
| httpOnly cookie                                         | JavaScript can't read it, so an XSS bug can't steal the token.                                                  | Token in `localStorage` + `Authorization` header: readable by any script on the page.                                               |
| `sameSite=lax`                                          | The browser won't send the cookie on most cross-site requests (CSRF protection).                                | `strict` breaks some normal links; a CSRF token is extra work.                                                                      |
| Hashing the token in the DB                             | If the DB leaks, the stored values can't be used as cookies.                                                    | Storing the raw token is simpler but less safe.                                                                                     |
| scrypt (built into Node)                                | Slow, salted and memory-hard; no extra package.                                                                 | bcrypt / argon2: also good, but need a native package.                                                                              |
| Same error for wrong email or wrong password            | Doesn't reveal which emails are registered (user enumeration). A dummy hash runs too, so the timing is similar. | Separate messages are friendlier but leak information.                                                                              |
| Rate limit (20 / 15 min / IP) on login, register, guest | Slows down password guessing.                                                                                   | Account lockout: can be abused to lock other people out.                                                                            |
| Guests as real `User` rows                              | The game code only ever deals with "a user"; upgrading is just an update.                                       | Guest identity only in the browser: lost when the browser storage is cleared and can't own data on the server.                      |

### Email verification (added to Phase 1)

**Why:** without it, anyone can register with someone else's email. Verifying proves the person owns the inbox.

**Flow**

1. On register, the server makes a random 6-digit code with `crypto.randomInt` (not `Math.random`, which is predictable).
2. Only `sha256(code)` is stored on the user row, with an expiry 15 minutes ahead.
3. The code is emailed with **nodemailer**:
   - real SMTP if `SMTP_HOST` is set (for example Gmail with an app password);
   - otherwise, in development, an **Ethereal** test inbox, and the server log prints a preview link.
4. The player types the code into the banner, then `POST /auth/verify-email` sets `emailVerifiedAt`.
5. Limits: 5 wrong guesses per code (then 429, ask for a new one), and 60 seconds between resends so we can't be used to spam an inbox. The rate limiter is on top of that.
6. If the email fails to send, the sign up still works; the player presses "Resend code".

**Code vs link (alternative)**
| 6-digit code (chosen) | Magic link |
|---|---|
| Works even if the email is opened on a different device | One click, nicer UX |
| No token in URLs, browser history or server logs | The token sits in the URL; email scanners may "click" it |
| Small search space, so it needs attempt limits | Long random token, so guessing isn't a problem |

**Limitations:** unverified users can still play (only a banner). The plan is to require verification for the leaderboard. A 6-digit hash could be brute forced offline if the DB leaked, but it expires in 15 minutes; an HMAC with a server secret would fix that.

### Validation at the trust boundary

- Display name: 2-20 chars, letters/numbers/space/`_`/`-` (no HTML in the lobby).
- Email: lowercased, basic format check, unique in the DB (P2002 becomes **409**).
- Password: 8-128 chars (the max stops someone sending a huge string to burn CPU in scrypt).
- JSON body limit 10kb.

### Known limitations (honest bits for the evaluation)

- A socket that is already connected stays connected after logout until it disconnects (only the handshake is checked).
- The rate limiter memory store resets on restart and isn't shared between servers (Redis would fix it).
- No email verification or password reset. *(Fixed: verification later in Phase 1, password reset in Phase 6.)*
- Any signed-in player can still join any session if they know the ID. *(Fixed: membership in Phase 2, invite codes in Phase 7.)*

### Demo script for the video

1. Open the app and play as a guest called "Alice". Show the `bb_session` cookie in DevTools > Application > Cookies, with HttpOnly ticked.
2. In the console, type `document.cookie` and show that `bb_session` is not there (httpOnly).
3. In another browser, create an account for "Bob" and join with Alice's invite code. Alice sees Bob appear in the player list.
4. Sign out, then try `fetch("http://localhost:5000/api/v1/game/sessions", {method:"POST", credentials:"include"})` and show the 401.
5. Show the `AuthSession` table in Prisma Studio: only hashes, no raw tokens.

## Phase 2: Session ownership and per-player scores

### The bug that started this

When Bob answered correctly, Alice's browser also said "Correct answer, you scored 100 points". The socket broadcast didn't say **who** answered, so every browser assumed it was "you". Also, only one score existed (the session score), so there was no way to tell players apart.

### Scoring rule (decided)

- **Team score** = `GameSession.score`. Everyone in the session shares it and sees it go up.
- **Personal score** = `SessionPlayer.score`. Only the player who solved the puzzle gets the points.
- Both are updated **in the same serializable transaction**, so they can never disagree. Two players answering at the same moment still can't both score (the existing retry/conflict logic).
- Every `PuzzleAttempt` now stores `userId`, so we know who made each guess (useful for stats later).

### Ownership / authorization

- `SessionPlayer` table with `@@unique([gameSessionId, userId])`. The **database** stops duplicate joins, not just the app code.
- You become a player by creating a session (host) or joining it. *(Since Phase 7 you join with the invite code, `POST /game/join`.)*
- Reading a session, creating puzzles, answering and skipping all check membership. A non-player gets **403** `NOT_A_PLAYER`.
- The Socket.IO `game:join` also checks membership, so non-players don't get the live events either.
- This prevents **IDOR** (insecure direct object reference): knowing an ID isn't enough, you have to be a member. The demo for this is in the test below.
- Removed the old `/api/v1/banana/*` routes. They let anyone submit answers with no login at all.

### Player list (event-driven)

- New event `game:players`: the list with scores plus `online` (does the player have a socket in the room?).
- Sent on join, leave, disconnect and after a correct answer. Players with 2 tabs count once.

### Tested (curl, 3 guests)

| Test                               | Result                     |
| ---------------------------------- | -------------------------- |
| Eve (not joined) reads the session | 403                        |
| Eve answers a puzzle               | 403                        |
| Bob joins, then answers correctly  | Bob 100, Alice 0, team 100 |
| Join with no cookie                | 401                        |

### Alternatives / limits

- The invite code is the session ID (a cuid, hard to guess). Better: a short separate join code that the host can rotate, or invite-only sessions. *(Fixed in Phase 7.)*
- A host can't kick players yet. *(Fixed in Phase 7.)*

## Phase 3: Leaderboard and player stats

### What's new

- **Global leaderboard** (`GET /api/v1/players/leaderboard?limit=10`): the top players by total points across all their games.
- **Player stats** (`GET /api/v1/players/me/stats` or `/players/:userId/stats`): rank, total points, games, puzzles solved, best game, accuracy (correct guesses / all guesses).
- **Home screen:** "Your stats" and the leaderboard.
- **In a game:** click a player in the lobby to see their stats.
- **Live:** after any correct answer the server emits `leaderboard:changed`, and clients refetch.

### Decisions

| Decision                                                      | Why                                                                                   | Alternative                                                                                       |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Only **verified** accounts are ranked                         | Makes email verification matter; stops throwaway or guest accounts spamming the board | Rank everyone: easy to cheat with new guests                                                      |
| Totals worked out on request (`groupBy` over `SessionPlayer`) | Always correct; no second copy of the score that could drift                          | A stored `totalScore` on `User`: faster reads, but has to be updated in every scoring transaction |
| Socket sends only a "changed" ping, not the data              | One source of truth (the REST API); small messages                                    | Push the full board to everyone: wasteful when most clients aren't looking at it                  |
| Stats need sign in, no emails exposed                         | Stops scraping; privacy (only display names + numbers)                                | Public API                                                                                        |
| `limit` clamped to 1-50                                       | Nobody can ask for the whole table in one request                                     | No limit: easy way to make the DB work hard                                                       |

### Tested (script against the DB)

- A guest with 5000 points is **not** on the board; verified players are, in score order.
- A player's `rank` from the stats endpoint matches their position on the board.
- An unknown player id gives 404 `PLAYER_NOT_FOUND`.

### Limits

- `groupBy` over all rows is fine at this size, but at scale it would need a stored total or a materialised view.
- The `leaderboard:changed` ping only reaches clients with an open socket (in a game). The home screen refetches when you come back to it.

## Phase 4: Race mode and difficulty levels

### Why (critical evaluation)
After Phase 3, multiplayer had no real point. Everyone saw the same puzzle, the first correct answer took the points, and the "team score" was only everyone's points added up. Nobody won or lost anything, so it changed nothing. The guesses were also shared, so one player's wrong guesses used up everyone's tries. I changed it to a **race**, which matches how the game was actually being played.

### Rules
- A game is **5 puzzles**. When the last one ends (solved, failed, skipped or expired), the session becomes `COMPLETED` and everyone gets the results screen (`game:finished` event).
- The **first correct answer** takes the points. The highest score at the end wins (a draw is possible).
- **Speed bonus:** up to +50% for solving straight away, going down to 0 at 30 seconds (`calculatePoints`).
- **Everyone has their own guesses.** A puzzle only fails when every player has used all of theirs.
- **Difficulty** is picked when you create a game. The Banana API has no difficulty option (I checked its docs), so the levels are our own rules:

| Level | Time | Guesses | Points |
|---|---|---|---|
| Easy | 5 min | 10 | 100 |
| Medium | 3 min | 5 | 200 |
| Hard | 90 s | 3 | 400 |

### How it's built
- `GameSession.difficulty` (enum) and `puzzlesPerGame`; the index `PuzzleAttempt(puzzleId, userId)` makes counting one player's guesses quick.
- The rules live in one place: `DIFFICULTY_SETTINGS` in `game.service.ts`. The frontend only shows them; the server enforces them.
- Ending the game happens **in the same serializable transaction** that ends the last puzzle, so two players can't "finish" it twice.
- A countdown timer in the UI is only for display. The server checks the time itself on every action, so changing the browser clock doesn't help.

### Tested
- Unit tests (`tests/race.test.ts`): the bonus is 100% at 0 s, 50% at 15 s and 0 after 30 s; harder levels have less time, fewer guesses and more points.
- DB script with 2 players:

| Check | Result |
|---|---|
| Bad difficulty | `INVALID_DIFFICULTY` |
| A guesses wrong 3 times | the puzzle stays ACTIVE; "Waiting for the others" |
| A's 4th guess | `NO_ATTEMPTS_REMAINING` |
| B also uses all 3 | the puzzle becomes FAILED |
| B solves the last puzzle straight away | 600 points (400 + 200 bonus); the game becomes COMPLETED |
| Next puzzle after the end | refused |

- In the browser: picked Hard, then saw the timer, "Your guesses 0/3" and "Puzzle 1/5". A fast correct answer gave 463 points (400 + 63 bonus) and showed the results screen. "Play again" started a new Hard game.

### Alternatives I considered
- **Co-op mode** (shared lives, a team streak): a real reason to work together, but it needs new rules and a separate team leaderboard. Race mode was simpler and fit how people were already playing.
- **Speed bonus by position** (1st, 2nd, 3rd to solve): only one person can solve each puzzle, so a time-based bonus is clearer.

### Limits
- "Play again" makes a new game; the other players have to join with the new invite code.
- Any player can still skip the puzzle for everyone.

## Phase 5: Reconnect, loading/error states and mobile

### Disconnect and reconnect
- **The game is in the URL** (`?game=<id>`, kept up to date with `history.replaceState`). A refresh, a closed tab or a phone losing signal doesn't lose the game: on load the page sees `?game=` and joins again. The same link was the **invite link** ("Copy link" in the lobby). A friend who opens it picks a name and goes straight into the game. *(Since Phase 7 the invite link is `?invite=<code>`; `?game=<id>` only works for players already in the game.)*
- **Socket drops:** Socket.IO reconnects by itself, but the server forgets the rooms, so every (re)connect sends `game:join` again. After a *re*connect the page also reloads the game from REST, because any events sent while we were offline (answers, a new puzzle, game over) were missed. Events are fire-and-forget; the database is the source of truth.
- A yellow **"Connection lost. Reconnecting... your game is saved"** banner shows while the socket is down. Nothing is lost, because every score and guess is already in PostgreSQL.

### Loading and error states
- `fetch` failing with no response ("Failed to fetch") becomes "Can't reach the game server. Check your connection and try again."
- 429 from the rate limiter becomes a friendly "going a bit fast" message.
- Buttons are disabled while a request is in flight. Together with the serializable transactions on the server, this stops double submissions.

### Feedback and mobile
- A correct answer **pops**, a wrong one **shakes** (CSS keyframes in `globals.css`). They use `motion-safe:`, so people who turned on "reduce motion" in their OS don't get them (accessibility).
- During a game the header shrinks and the 4 stat cards sit in one row, so on a 375px phone the puzzle, answer box and Submit fit on the first screen with no sideways scrolling.
- The page title is now "Banana Blitz" (it was "Create Next App").

### Tested in the browser
| Check | Result |
|---|---|
| Create a game | the URL becomes `?game=<id>` |
| Reload with that URL | back in the same game, the timer still counting |
| Stop the backend | the banner shows, the lobby says "Connecting..." |
| Start the backend again | the banner goes away, the lobby is "Live", back in the room |
| 375px wide | no horizontal scroll; the puzzle and Submit fit on screen |

### Alternatives / limits
- **Session ID in `localStorage`** instead of the URL: it survives a refresh too, but can't be shared as a link, and two tabs would fight over it.
- **Socket.IO connection state recovery** (it replays missed events): it needs the server to buffer events. Reloading from REST is simpler and always correct.
- A puzzle can expire while you're offline; you see it as expired when you come back.

## Phase 6: Password reset ("Forgot password?")

### Flow
1. On **Sign in**, "Forgot password?" asks for the email. `POST /api/v1/auth/forgot-password`.
2. If the email belongs to an account with a password, the server makes a 6 digit code, stores **sha256(code)** in `User.resetCodeHash` with a 15 minute expiry, and emails the code.
3. The player types the code and a new password. `POST /api/v1/auth/reset-password`.
4. The server checks the code, saves the new scrypt hash, **deletes every `AuthSession` of that user**, and signs this browser in with a fresh cookie.

### Security choices
- **No account enumeration.** `forgot-password` always answers "If an account uses this email, a reset code is on its way", known email or not. The email is sent without waiting for it, so the response time doesn't give it away either. Every reset failure (unknown email, wrong code, expired, too many tries, already used) is the same `400` with the same message.
- **Only the hash is stored.** Same as session tokens: a database leak doesn't give working codes.
- **Limited guesses.** 5 guesses per code, 1 in a million each. The guess is counted in one `UPDATE ... WHERE resetCodeAttempts < 5` *before* checking it, so 10 requests sent at the same moment can't all get past the limit (a test sends 5 at once).
- **Single use.** The password change only goes through if the code hash is still the one we checked, inside a transaction. Two requests with the same code: one wins.
- **Sign out everywhere.** If someone stole a session cookie, resetting the password kills it.
- **Separate from the verification code.** Own columns, so a verification code can't reset a password.
- Getting the code proves the player owns the inbox, so a successful reset also marks the email as verified.
- Rate limited by the same `credentialLimiter` as login (20 per 15 minutes per IP), plus one reset email per minute per account.

### Tested
- Automated: `tests/password-reset.test.ts` (6 tests, see `TESTING.md` 3.5).
- Browser: Sign in, Forgot password?, email, code, new password, lands signed in on the dashboard.

### Alternatives I considered
- **Reset link with a long random token** (`/reset?token=...`) instead of a 6 digit code: stronger per guess and one click, but the token ends up in browser history, server logs and the `Referer` header, and the frontend needs a new page. The 6 digit code reuses the email verification design and the guess limit makes it safe.
- **Security questions:** weak (answers are often public) and another secret to store.
- **No reset, "Sign in with Google" (OAuth) instead:** the provider handles recovery, but guests and players without a Google account would be left out.

### Limits
- `forgot-password` does one more database write for a real account than for an unknown one. The time difference is tiny but not zero.
- The rate limiter is in memory (resets on restart, not shared between servers).

## Phase 7: Host controls (kick a player, new invite code)

### What changed
- **Invite codes.** Each game has an 8 character code (`GameSession.inviteCode`, unique). Friends join with `POST /game/join { inviteCode }` or a link `/?invite=<code>`. The session id alone no longer lets anyone join: before, the id in the URL *was* the invite, and it could never be taken back.
- **New code (host only).** `POST /game/sessions/:id/invite-code` swaps the code. Old links stop working; players already in the game stay. The server sends `game:invite-code` so everyone's "Copy link" uses the new one.
- **Kick (host only).** `DELETE /game/sessions/:id/players/:userId` deletes the player's `SessionPlayer` row and adds them to `GameSession.kickedUserIds`. The server sends `game:kicked` to that player's sockets, takes them out of the room, and sends the new player list to the rest.
- The host is the player who created the game (`GameSession.userId`).

### Why it's built this way
- **Authorization, not just authentication.** Being signed in isn't enough: the server checks the caller *is the host* (403 `NOT_HOST`) on every host action. The buttons are hidden for other players, but the server check is what matters.
- **Kicked means kicked.** Deleting the membership row makes every existing check (REST 403, socket room join) refuse them with no new code. The `kickedUserIds` list stops them joining again, even with a fresh invite code.
- **No race between kick and join.** Join and kick run in serializable transactions, so a join at the same moment as a kick can't sneak back in.
- **REST changes, socket announces.** Same pattern as the rest of the game: the kick is a REST call that is validated and tested, and the socket events only tell browsers what happened.
- **Codes are capability tokens.** Whoever has the code can join, like a "anyone with the link" share. Rotating it is how the host revokes it. No 0/O or 1/I in the alphabet, so codes can be read out loud. 32^8 is about 10^12 codes and joins are rate limited (30 per 15 min per IP), so guessing is not practical.

### Tested
- Automated: `tests/host-controls.test.ts` (8 tests, see `TESTING.md` 3.6).
- Browser: host created a game, a second player joined with the code and appeared live with a Kick button; kick removed them from the list; "New code" changed the code; the kicked player got 403 with the new code; `/?invite=<code>` (lower case too) joined and the URL switched to `?game=<id>`; a wrong code shows an error on the dashboard.

### Alternatives I considered
- **Separate `SessionBan` table** instead of the `kickedUserIds` array: more "proper" relational design, but one more table and join for a list that holds a handful of ids per game.
- **Ban by IP** as well: a kicked guest can make a new guest account and join again if they still have a valid code. Blocking IPs would also block everyone else on the same Wi-Fi. The host can make a new code instead.
- **Approve each join (waiting room):** stronger, but slower to start a game with friends.

### Limits
- A kicked **guest** can come back as a *new* guest if they still have the current code. Fix: the host presses "New code".
- If the host leaves, nobody else can kick or make codes (no host hand-over).
- No retry if two games ever got the same code (1 in 10^12); the unique index turns it into an error instead of a shared code.

## Phase 8: Puzzle bank (Banana API down)

### The problem
Every new puzzle called the Banana API. When it was slow or down, players waited 15 seconds and then got "An unexpected error occurred". The game depended completely on a server I don't control.

### What I built
- `CachedPuzzle` table: one row per puzzle image (`questionUrl` unique) with its solution, how often it was served and when. The migration fills it with every puzzle already in the database.
- `PuzzleBankService.getPuzzle(usedUrls)` decides where a puzzle comes from:
  1. API works: use it, and save a copy in the bank (upsert, so the same image twice is still one row).
  2. API fails: open the **circuit breaker** for 30 seconds and take a puzzle from the bank.
  3. While the breaker is open, skip the API and go straight to the bank.
  4. The bank picks the **least served** puzzle that this game hasn't had (random among equals). Nothing left: `503 PUZZLE_SOURCE_UNAVAILABLE` with a clear message.
- API timeout cut from 15 to 5 seconds.
- `Puzzle.fromCache` records where each puzzle came from; the UI shows an "Offline puzzle (Banana API is down)" label.
- `pnpm --filter backend puzzles:fill [count]` asks the API for puzzles in advance (200 ms apart, to be polite to the server).

### Tested
- Automated: `tests/puzzle-bank.test.ts` (6 tests, API faked with `vi.spyOn`, real database). See `TESTING.md` 3.7.
- Browser: started the backend with `BANANA_API_URL` pointing at a dead address, created a game, got a puzzle straight away with the "Offline puzzle" label, and the image loaded.

### Alternatives and limits
See theme 3 (Interoperability) in Part 1: Redis, retries, and storing image bytes.

## Phase 9: Architecture review and event bus

### What I checked
- **Style:** a distributed client-server system in three tiers; the backend is a modular monolith of domain services (`auth`, `game`, `players`, `banana`, `socket`). Written up in `ARCHITECTURE.md` section 2, with the alternatives (microservices, separately deployed services, serverless) and how it would split.
- **Gaps found:**
  1. `socket.ts` queried Prisma directly to check room joins, skipping the service layer. Now it calls `gameService.assertCanWatch()`, so only services touch the database and the socket check uses the same rules (and error codes) as REST.
  2. Two-way dependency: `game.controller.ts` imported the socket module, and the socket module imported the game service. Fixed with the event bus.

### The event bus
- `events/game-events.ts`: a typed wrapper around Node's `EventEmitter`. `publish(name, payload)` and `subscribe(name, listener)`; the payload types are checked by TypeScript for every event name.
- Controllers publish; `subscribeToGameEvents()` in `socket.ts` is the one place that maps domain events to Socket.IO messages.
- Listener errors (thrown or rejected promises) are caught and logged.

### Tested
- `tests/game-events.test.ts`: every subscriber gets the payload; a throwing or rejecting listener doesn't break the publisher or the other listeners.
- The full suite (52 tests) still passes, so the refactor didn't change behaviour.
- Browser: the host's screen in the browser, a second player through the API. The second player joining, answering correctly (score and position updated), being kicked, and the host's new code all showed up live, so every event still reaches the room through the bus.
