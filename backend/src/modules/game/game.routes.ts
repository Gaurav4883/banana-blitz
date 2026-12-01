// Partly AI-assisted (Claude, Anthropic): join, kick and invite code routes, reviewed by me.
import { Router } from "express";
import rateLimit from "express-rate-limit";
import { gameController } from "./game.controller";

const router = Router();

// guessing invite codes: 30 tries per 15 min per IP
const joinLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: { success: false, message: "Too many attempts, try again later" },
});

router.post("/sessions", gameController.createSession);
router.get("/sessions/:sessionId", gameController.getSession);
// join with the invite code; rejoining your own game is GET /sessions/:id
router.post("/join", joinLimiter, gameController.joinByInvite);
// host only
router.delete(
  "/sessions/:sessionId/players/:userId",
  gameController.kickPlayer,
);
router.post(
  "/sessions/:sessionId/invite-code",
  gameController.rotateInviteCode,
);
router.post("/sessions/:sessionId/puzzles", gameController.createPuzzle);
router.post("/puzzles/:puzzleId/answer", gameController.submitAnswer);
router.post("/puzzles/:puzzleId/skip", gameController.skipPuzzle);

export default router;
