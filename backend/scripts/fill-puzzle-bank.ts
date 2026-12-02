// AI-assisted (Claude, Anthropic): fills the puzzle bank, reviewed by me.
//
// Asks the Banana API for puzzles and saves them in the CachedPuzzle table,
// so the game has puzzles to fall back on if the API goes down (e.g. on demo
// day). Run: pnpm --filter backend puzzles:fill [count]   (default 50)
import { prisma } from "../src/config/prisma";
import { bananaApiService } from "../src/modules/banana/banana.service";
import { puzzleBankService } from "../src/modules/banana/puzzle-bank.service";

async function main() {
  const count = Number(process.argv[2]) || 50;
  let saved = 0;

  for (let i = 0; i < count; i++) {
    try {
      await puzzleBankService.save(await bananaApiService.fetchPuzzle());
      saved++;
    } catch (error) {
      console.warn(`Puzzle ${i + 1} failed:`, (error as Error).message);
    }
    // be polite to someone else's server
    await new Promise((resolve) => setTimeout(resolve, 200));
  }

  const total = await prisma.cachedPuzzle.count();
  console.log(`Saved ${saved}/${count}. The bank now holds ${total} puzzles.`);
}

main().finally(() => prisma.$disconnect());
