// AI-assisted (Claude, Anthropic): puzzle bank fallback tests, reviewed by me.
//
// The Banana API is faked (vi.spyOn), the puzzle bank is the real table in
// the database (docker compose up first).
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { prisma } from "../src/config/prisma";
import { bananaApiService } from "../src/modules/banana/banana.service";
import { PuzzleBankService } from "../src/modules/banana/puzzle-bank.service";

const run = Date.now().toString(36);
const url = (n: number) =>
  `https://www.sanfoh.com/uob/banana/data/test-${run}-${n}.png`;

const apiWorks = (n: number, solution = n) =>
  vi
    .spyOn(bananaApiService, "fetchPuzzle")
    .mockResolvedValue({ question: url(n), solution });

const apiDown = () =>
  vi
    .spyOn(bananaApiService, "fetchPuzzle")
    .mockRejectedValue(new Error("Banana API returned HTTP 503"));

/** every image in the bank except the given test ones, to make the bank look small */
async function allOtherUrls(keep: string[]) {
  const rows = await prisma.cachedPuzzle.findMany({
    select: { questionUrl: true },
  });
  return rows.map((r) => r.questionUrl).filter((u) => !keep.includes(u));
}

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await prisma.cachedPuzzle.deleteMany({
    where: { questionUrl: { contains: `test-${run}-` } },
  });
  await prisma.$disconnect();
});

describe("puzzle bank", () => {
  it("uses the API when it works and keeps a copy", async () => {
    apiWorks(1);
    const puzzle = await new PuzzleBankService().getPuzzle([]);

    expect(puzzle).toEqual({ question: url(1), solution: 1, fromCache: false });
    const saved = await prisma.cachedPuzzle.findUnique({
      where: { questionUrl: url(1) },
    });
    expect(saved?.solution).toBe(1);
  });

  it("the same image from the API again doesn't make a second row", async () => {
    apiWorks(1);
    await new PuzzleBankService().getPuzzle([]);
    expect(
      await prisma.cachedPuzzle.count({ where: { questionUrl: url(1) } }),
    ).toBe(1);
  });

  it("serves a banked puzzle when the API is down", async () => {
    apiWorks(2);
    await new PuzzleBankService().getPuzzle([]);
    vi.restoreAllMocks();

    apiDown();
    const others = await allOtherUrls([url(2)]);
    const puzzle = await new PuzzleBankService().getPuzzle(others);

    expect(puzzle).toEqual({ question: url(2), solution: 2, fromCache: true });
  });

  it("never repeats a puzzle the game already had", async () => {
    apiDown();
    const others = await allOtherUrls([url(1), url(2)]);
    const bank = new PuzzleBankService();

    const first = await bank.getPuzzle([...others, url(1)]);
    expect(first.question).toBe(url(2));
  });

  it("after a failure it skips the API for a while (circuit breaker)", async () => {
    const fetch = apiDown();
    const bank = new PuzzleBankService();

    await bank.getPuzzle([]);
    await bank.getPuzzle([]);

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(bank.isApiDown()).toBe(true);
  });

  it("gives a clear error when the API is down and nothing is left", async () => {
    apiDown();
    const everything = await allOtherUrls([]);

    await expect(
      new PuzzleBankService().getPuzzle(everything),
    ).rejects.toThrow("PUZZLE_SOURCE_UNAVAILABLE");
  });
});
