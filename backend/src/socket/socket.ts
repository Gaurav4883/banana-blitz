// Partly AI-assisted (Claude, Anthropic): socket handshake auth, membership check, player list, leaderboard and race events, kick, event bus listeners, reviewed by me.
import { Server as HttpServer } from "http";
import { Server, Socket } from "socket.io";
import { gameEvents } from "../events/game-events";
import { readSessionCookie } from "../modules/auth/auth.middleware";
import { authService } from "../modules/auth/auth.service";
import { gameService } from "../modules/game/game.service";

let io: Server;

const ROOM_PREFIX = "game:";

interface JoinGamePayload {
  sessionId: string;
}

function getRoomName(sessionId: string) {
  return `${ROOM_PREFIX}${sessionId}`;
}

function broadcastPlayerCount(sessionId: string) {
  const roomName = getRoomName(sessionId);
  const playerCount = io.sockets.adapter.rooms.get(roomName)?.size ?? 0;

  io.to(roomName).emit("game:player-count", {
    sessionId,
    playerCount,
  });
}

async function handleJoinGame(socket: Socket, payload: JoinGamePayload) {
  if (
    !payload ||
    typeof payload.sessionId !== "string" ||
    !payload.sessionId.trim()
  ) {
    socket.emit("game:error", {
      message: "A valid session ID is required",
    });
    return;
  }

  // Same rules as the REST API, checked by the game service (the socket
  // layer has no database access): only players of a running game get its
  // live events.
  const refused: Record<string, string> = {
    GAME_SESSION_NOT_FOUND: "Game session not found",
    GAME_SESSION_NOT_ACTIVE: "This game session is not active",
    NOT_A_PLAYER: "Join this game before connecting to it",
  };

  try {
    try {
      await gameService.assertCanWatch(payload.sessionId, socket.data.user.id);
    } catch (error) {
      const message =
        error instanceof Error ? refused[error.message] : undefined;
      if (!message) throw error;
      socket.emit("game:error", { message });
      return;
    }

    const session = { id: payload.sessionId };

    const roomName = getRoomName(session.id);

    // Avoid joining the same room multiple times.
    if (socket.rooms.has(roomName)) {
      socket.emit("game:joined", {
        sessionId: session.id,
        message: "Already joined this game",
      });
      return;
    }

    await socket.join(roomName);

    socket.emit("game:joined", {
      sessionId: session.id,
      message: "Successfully joined the game",
    });

    socket.to(roomName).emit("game:player-joined", {
      sessionId: session.id,
      socketId: socket.id,
      userId: socket.data.user.id,
      displayName: socket.data.user.displayName,
    });

    broadcastPlayerCount(session.id);
    void emitPlayers(session.id);

    console.log(
      `Socket ${socket.id} (${socket.data.user.displayName}) joined ${roomName}`,
    );
  } catch (error) {
    console.error("Socket join error:", error);

    socket.emit("game:error", {
      message: "Unable to join the game",
    });
  }
}

export function initializeSocket(
  httpServer: HttpServer,
  frontendOrigin: string,
): Server {
  io = new Server(httpServer, {
    cors: {
      origin: frontendOrigin,
      methods: ["GET", "POST"],
      credentials: true,
    },
  });

  // Same cookie as the REST API. The handshake is a normal HTTP request so
  // the browser sends bb_session with it. No valid session = no connection.
  // Note: this only checks once at connect, a socket that's already open
  // stays open after logout until it disconnects.
  io.use(async (socket, next) => {
    try {
      const token = readSessionCookie(socket.handshake.headers.cookie);
      const user = await authService.getUserFromToken(token);

      if (!user) return next(new Error("UNAUTHORIZED"));

      socket.data.user = user;
      next();
    } catch (error) {
      console.error("Socket auth error:", error);
      next(new Error("UNAUTHORIZED"));
    }
  });

  io.on("connection", (socket) => {
    console.log(`Socket connected: ${socket.id}`);

    socket.on("game:join", (payload: JoinGamePayload) => {
      void handleJoinGame(socket, payload);
    });

    socket.on("game:leave", async (payload: JoinGamePayload) => {
      if (!payload || typeof payload.sessionId !== "string") {
        return;
      }

      const roomName = getRoomName(payload.sessionId);

      if (!socket.rooms.has(roomName)) {
        return;
      }

      await socket.leave(roomName);

      socket.to(roomName).emit("game:player-left", {
        sessionId: payload.sessionId,
        socketId: socket.id,
        displayName: socket.data.user.displayName,
      });

      broadcastPlayerCount(payload.sessionId);
      void emitPlayers(payload.sessionId);
    });

    socket.on("disconnecting", () => {
      for (const roomName of socket.rooms) {
        if (roomName.startsWith(ROOM_PREFIX)) {
          const sessionId = roomName.slice(ROOM_PREFIX.length);

          // Other room members receive the departure event.
          socket.to(roomName).emit("game:player-left", {
            sessionId,
            socketId: socket.id,
            displayName: socket.data.user.displayName,
          });

          // Allow the room membership to update before counting.
          setTimeout(() => {
            broadcastPlayerCount(sessionId);
            void emitPlayers(sessionId);
          }, 0);
        }
      }
    });

    socket.on("disconnect", (reason) => {
      console.log(`Socket disconnected: ${socket.id} (${reason})`);
    });
  });

  subscribeToGameEvents();

  return io;
}

/**
 * Turns game events from the event bus into Socket.IO messages. This is the
 * only place that knows which room gets which socket event.
 */
function subscribeToGameEvents() {
  gameEvents.subscribe("puzzle.created", ({ sessionId, puzzle }) =>
    emitToGameSession(sessionId, "game:puzzle-updated", puzzle),
  );

  gameEvents.subscribe(
    "answer.submitted",
    async ({ sessionId, update, correct }) => {
      emitToGameSession(sessionId, "game:answer-updated", update);
      if (correct) {
        emitLeaderboardChanged();
        await emitPlayers(sessionId);
      }
    },
  );

  gameEvents.subscribe(
    "puzzle.skipped",
    ({ sessionId, puzzleId, displayName }) =>
      emitToGameSession(sessionId, "game:puzzle-skipped", {
        puzzleId,
        displayName,
      }),
  );

  gameEvents.subscribe("game.finished", ({ sessionId }) =>
    emitGameFinished(sessionId),
  );

  gameEvents.subscribe("player.joined", ({ sessionId }) =>
    emitPlayers(sessionId),
  );

  gameEvents.subscribe("player.kicked", async ({ sessionId, userId }) => {
    await removeUserFromRoom(sessionId, userId);
    await emitPlayers(sessionId);
  });

  gameEvents.subscribe("invite.rotated", ({ sessionId, inviteCode }) =>
    emitToGameSession(sessionId, "game:invite-code", { sessionId, inviteCode }),
  );
}

export function getSocketServer(): Server {
  if (!io) {
    throw new Error("Socket.IO has not been initialized");
  }

  return io;
}

export function emitToGameSession(
  sessionId: string,
  event: string,
  payload: unknown,
): void {
  if (!io) {
    console.warn("Socket.IO is not initialized; event was not broadcast");
    return;
  }

  io.to(getRoomName(sessionId)).emit(event, payload);
}

/**
 * Sends the player list (scores + who is online right now) to everyone in
 * the room. "Online" = has at least one socket in the room, so a player with
 * two tabs open only counts once and closing one tab doesn't mark them away.
 */
export async function emitPlayers(sessionId: string): Promise<void> {
  if (!io) return;

  try {
    const roomName = getRoomName(sessionId);
    const sockets = await io.in(roomName).fetchSockets();
    const onlineIds = new Set(sockets.map((s) => s.data.user?.id));
    const players = await gameService.getPlayers(sessionId);

    io.to(roomName).emit("game:players", {
      sessionId,
      players: players.map((player) => ({
        ...player,
        online: onlineIds.has(player.userId),
      })),
    });
  } catch (error) {
    console.error("Failed to send player list:", error);
  }
}

/**
 * After the host kicks someone: every socket of that user (they may have
 * two tabs open) is told and taken out of the room, so they stop getting
 * this game's events straight away. Rejoining the room is blocked by the
 * membership check in handleJoinGame.
 */
export async function removeUserFromRoom(
  sessionId: string,
  userId: string,
): Promise<void> {
  if (!io) return;

  const roomName = getRoomName(sessionId);
  const sockets = await io.in(roomName).fetchSockets();

  for (const s of sockets) {
    if (s.data.user?.id !== userId) continue;
    s.emit("game:kicked", { sessionId });
    s.leave(roomName);
  }

  broadcastPlayerCount(sessionId);
}

/**
 * Tells every connected client the leaderboard may have changed.
 * Only a "go refetch" ping, the clients ask the REST API for the actual
 * numbers so there's one source of truth.
 */
export function emitLeaderboardChanged(): void {
  io?.emit("leaderboard:changed");
}

/**
 * Race mode: the game is over, send everyone the final standings.
 * Players come back sorted by score so [0] is the winner (ties share it).
 */
export async function emitGameFinished(sessionId: string): Promise<void> {
  if (!io) return;

  try {
    const players = await gameService.getPlayers(sessionId);
    io.to(getRoomName(sessionId)).emit("game:finished", { sessionId, players });
    emitLeaderboardChanged();
  } catch (error) {
    console.error("Failed to send game results:", error);
  }
}
