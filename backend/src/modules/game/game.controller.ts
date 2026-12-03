// Partly AI-assisted (Claude, Anthropic): auth checks, membership checks, leaderboard and race mode events, host controls, event bus, reviewed by me.
import { Request, Response } from "express";
import { gameService } from "./game.service";
import { gameEvents } from "../../events/game-events";

// The controller only publishes what happened. socket/socket.ts subscribes
// and sends the Socket.IO events, so this file doesn't know about sockets.

// If an action ended the game (e.g. the last puzzle expired) the error is
// GAME_FINISHED, tell the room so everyone gets the results screen.
function announceIfFinished(sessionId: string | undefined, error: unknown) {
  if (
    sessionId &&
    error instanceof Error &&
    error.message === "GAME_FINISHED"
  ) {
    gameEvents.publish("game.finished", { sessionId });
  }
}

function sendError(res: Response, error: unknown) {
  const code = error instanceof Error ? error.message : "INTERNAL_ERROR";

  const knownErrors: Record<string, { status: number; message: string }> = {
    GAME_SESSION_NOT_FOUND: {
      status: 404,
      message: "Game session not found",
    },
    GAME_SESSION_NOT_ACTIVE: {
      status: 409,
      message: "This game session is not active",
    },
    PUZZLE_NOT_FOUND: {
      status: 404,
      message: "Puzzle not found",
    },
    PUZZLE_NOT_ACTIVE: {
      status: 409,
      message: "This puzzle is no longer active",
    },
    PUZZLE_EXPIRED: {
      status: 410,
      message: "This puzzle has expired",
    },
    NO_ATTEMPTS_REMAINING: {
      status: 409,
      message: "No attempts remaining",
    },
    INVALID_ANSWER: {
      status: 400,
      message: "Please submit a valid numeric answer",
    },
    NOT_A_PLAYER: {
      status: 403,
      message: "You are not a player in this game. Join it first.",
    },
    INVALID_DIFFICULTY: {
      status: 400,
      message: "Difficulty must be EASY, MEDIUM or HARD",
    },
    GAME_FINISHED: {
      status: 409,
      message: "This game is over",
    },
    INVITE_CODE_INVALID: {
      status: 404,
      message: "That invite code doesn't match any game. Ask the host for a new one.",
    },
    KICKED_FROM_GAME: {
      status: 403,
      message: "The host removed you from this game",
    },
    NOT_HOST: {
      status: 403,
      message: "Only the host can do that",
    },
    CANNOT_KICK_SELF: {
      status: 400,
      message: "The host can't kick themselves",
    },
    PLAYER_NOT_FOUND: {
      status: 404,
      message: "That player is not in this game",
    },
    PUZZLE_SOURCE_UNAVAILABLE: {
      status: 503,
      message:
        "The puzzle service is down and there are no saved puzzles left for this game. Try again in a minute.",
    },
    GAME_CONFLICT: {
      status: 409,
      message: "The game was updated by another player. Please try again.",
    },
  };

  const known = knownErrors[code];

  if (known) {
    return res.status(known.status).json({
      success: false,
      message: known.message,
    });
  }

  console.error("Game API error:", error);

  return res.status(500).json({
    success: false,
    message: "An unexpected error occurred",
  });
}

export const gameController = {
  async createSession(req: Request, res: Response) {
    try {
      // requireAuth runs before this so req.user is always set here
      const session = await gameService.createSession(
        req.user!.id,
        req.body?.difficulty ?? "MEDIUM",
      );

      return res.status(201).json({
        success: true,
        message: "Game session created",
        data: session,
      });
    } catch (error) {
      return sendError(res, error);
    }
  },

  async createPuzzle(req: Request, res: Response) {
    const sessionId = req.params.sessionId as string;

    try {
      if (!sessionId) {
        return res.status(400).json({
          success: false,
          message: "Session ID is required",
        });
      }

      const puzzle = await gameService.createPuzzle(sessionId, req.user!.id);
      gameEvents.publish("puzzle.created", { sessionId, puzzle });

      // might be an existing puzzle the player already guessed on
      const myAttemptsUsed = await gameService.countMyAttempts(
        puzzle.id,
        req.user!.id,
      );

      return res.status(201).json({
        success: true,
        message: "Puzzle generated",
        data: { ...puzzle, myAttemptsUsed },
      });
    } catch (error) {
      announceIfFinished(sessionId, error);
      return sendError(res, error);
    }
  },

  async submitAnswer(req: Request, res: Response) {
    let sessionId: string | undefined;

    try {
      const puzzleId = req.params.puzzleId as string;
      const { answer } = req.body as { answer?: unknown };

      if (!puzzleId) {
        return res.status(400).json({
          success: false,
          message: "Puzzle ID is required",
        });
      }

      if (typeof answer !== "number" || !Number.isFinite(answer)) {
        return res.status(400).json({
          success: false,
          message: "Answer must be a valid number",
        });
      }

      const userId = req.user!.id;
      sessionId = await gameService.getPuzzleSessionId(puzzleId);
      const result = await gameService.submitAnswer(puzzleId, answer, userId);
      const session = await gameService.getSession(sessionId, userId);

      const sharedUpdate = {
        puzzleId,
        result,
        puzzleStatus: result.puzzleStatus,
        // who answered, so the other browsers don't show "you scored"
        player: { userId, displayName: req.user!.displayName },
        session: {
          id: session.id,
          score: session.score,
          totalPuzzles: session.totalPuzzles,
          solvedPuzzles: session.solvedPuzzles,
        },
      };

      gameEvents.publish("answer.submitted", {
        sessionId,
        update: sharedUpdate,
        correct: result.correct,
      });
      if (result.gameFinished) {
        gameEvents.publish("game.finished", { sessionId });
      }

      return res.status(200).json({
        success: true,
        message: result.message,
        data: result,
      });
    } catch (error) {
      announceIfFinished(sessionId, error);
      return sendError(res, error);
    }
  },

  async skipPuzzle(req: Request, res: Response) {
    let sessionId: string | undefined;

    try {
      const puzzleId = req.params.puzzleId as string;

      if (!puzzleId) {
        return res.status(400).json({
          success: false,
          message: "Puzzle ID is required",
        });
      }

      sessionId = await gameService.getPuzzleSessionId(puzzleId);
      const result = await gameService.skipPuzzle(puzzleId, req.user!.id);

      gameEvents.publish("puzzle.skipped", {
        sessionId: result.sessionId,
        puzzleId,
        displayName: req.user!.displayName,
      });
      if (result.gameFinished) {
        gameEvents.publish("game.finished", { sessionId: result.sessionId });
      }

      return res.status(200).json({
        success: true,
        message: result.message,
        data: result,
      });
    } catch (error) {
      announceIfFinished(sessionId, error);
      return sendError(res, error);
    }
  },

  async getSession(req: Request, res: Response) {
    try {
      const sessionId = req.params.sessionId as string;

      if (!sessionId) {
        return res.status(400).json({
          success: false,
          message: "Session ID is required",
        });
      }

      const session = await gameService.getSession(sessionId, req.user!.id);

      return res.status(200).json({
        success: true,
        message: "Game session retrieved",
        data: session,
      });
    } catch (error) {
      return sendError(res, error);
    }
  },

  async joinByInvite(req: Request, res: Response) {
    try {
      const session = await gameService.joinByInviteCode(
        req.body?.inviteCode,
        req.user!.id,
      );

      gameEvents.publish("player.joined", {
        sessionId: session.id,
        userId: req.user!.id,
      });

      return res.status(200).json({
        success: true,
        message: "Joined the game",
        data: session,
      });
    } catch (error) {
      return sendError(res, error);
    }
  },

  async kickPlayer(req: Request, res: Response) {
    try {
      const sessionId = req.params.sessionId as string;
      const userId = req.params.userId as string;

      await gameService.kickPlayer(sessionId, req.user!.id, userId);

      // REST changed the data; the socket listener takes the kicked
      // player's sockets out of the room and sends the new player list
      gameEvents.publish("player.kicked", { sessionId, userId });

      return res.status(200).json({
        success: true,
        message: "Player removed",
        data: null,
      });
    } catch (error) {
      return sendError(res, error);
    }
  },

  async rotateInviteCode(req: Request, res: Response) {
    try {
      const sessionId = req.params.sessionId as string;
      const inviteCode = await gameService.rotateInviteCode(
        sessionId,
        req.user!.id,
      );

      gameEvents.publish("invite.rotated", { sessionId, inviteCode });

      return res.status(200).json({
        success: true,
        message: "New invite code made, old links no longer work",
        data: { inviteCode },
      });
    } catch (error) {
      return sendError(res, error);
    }
  },
};
