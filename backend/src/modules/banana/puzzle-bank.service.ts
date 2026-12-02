// AI-assisted (Claude, Anthropic): puzzle bank fallback and circuit breaker, reviewed by me.
//
// Where a new puzzle comes from. The Banana API first; if it is down, a
// puzzle it sent us earlier, from the CachedPuzzle table (the "puzzle bank").
//
//   1. API works   -> use its puzzle and save a copy in the bank
//   2. API fails   -> remember that for 30 s (circuit breaker) and use the bank
//   3. within 30 s -> skip the API, go straight to the bank (no 5 s timeout each time)
//   4. bank empty, or every banked puzzle already used in this game -> error
import { prisma } from "../../config/prisma";
import { BananaPuzzleData, bananaApiService } from "./banana.service";

// After a failure, don't try the API again for this long.
export const API_RETRY_AFTER_MS = 30 * 1000;

export interface SourcedPuzzle extends BananaPuzzleData {
  fromCache: boolean;
}

export class PuzzleBankService {
  // ponytail: kept in memory, per server process. Several servers would each
  // find out the API is down on their own; a shared flag (Redis) if that matters.
  private apiDownUntil = 0;

  /**
   * A puzzle for a game. `usedUrls` are the images this game already had,
   * so a banked puzzle is never repeated in the same game.
   */
  async getPuzzle(usedUrls: string[]): Promise<SourcedPuzzle> {
    if (Date.now() >= this.apiDownUntil) {
      try {
        const puzzle = await bananaApiService.fetchPuzzle();
        await this.save(puzzle);
        return { ...puzzle, fromCache: false };
      } catch (error) {
        this.apiDownUntil = Date.now() + API_RETRY_AFTER_MS;
        console.warn(
          "Banana API unavailable, using the puzzle bank for 30 s:",
          error instanceof Error ? error.message : error,
        );
      }
    }

    const cached = await this.takeFromBank(usedUrls);
    if (!cached) throw new Error("PUZZLE_SOURCE_UNAVAILABLE");

    return { ...cached, fromCache: true };
  }

  /** True while the breaker is open (the API failed in the last 30 s). */
  isApiDown() {
    return Date.now() < this.apiDownUntil;
  }

  /** Same image again from the API = update it, not a second row. */
  async save(puzzle: BananaPuzzleData) {
    await prisma.cachedPuzzle.upsert({
      where: { questionUrl: puzzle.question },
      create: { questionUrl: puzzle.question, solution: puzzle.solution },
      update: { solution: puzzle.solution, fetchedAt: new Date() },
    });
  }

  /**
   * The least served banked puzzle this game hasn't had (random among
   * equals), so the same few puzzles don't come up every time.
   */
  private async takeFromBank(usedUrls: string[]) {
    const rows = await prisma.$queryRaw<{ id: string; questionUrl: string; solution: number }[]>`
      SELECT "id", "questionUrl", "solution"
      FROM "CachedPuzzle"
      WHERE NOT ("questionUrl" = ANY(${usedUrls}::text[]))
      ORDER BY "timesServed" ASC, random()
      LIMIT 1`;

    const row = rows[0];
    if (!row) return null;

    await prisma.cachedPuzzle.update({
      where: { id: row.id },
      data: { timesServed: { increment: 1 }, lastServedAt: new Date() },
    });

    return { question: row.questionUrl, solution: row.solution };
  }
}

export const puzzleBankService = new PuzzleBankService();
