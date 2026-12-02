// Partly AI-assisted (Claude, Anthropic): auth, players, leaderboard, race mode and error handling calls, reviewed by me.
const API_BASE_URL =
  process.env.NEXT_PUBLIC_API_BASE_URL ?? "http://localhost:5000/api/v1";

interface ApiResponse<T> {
  success: boolean;
  message: string;
  data: T;
}

export interface User {
  id: string;
  displayName: string | null;
  email: string | null;
  isGuest: boolean;
  role: "PLAYER" | "ADMIN";
  emailVerifiedAt: string | null;
}

export type Difficulty = "EASY" | "MEDIUM" | "HARD";

// Same numbers as DIFFICULTY_SETTINGS on the backend, only used to show the
// player what they're picking. The server is what actually enforces them.
export const DIFFICULTIES: {
  value: Difficulty;
  label: string;
  detail: string;
}[] = [
  { value: "EASY", label: "Easy", detail: "5 min · 10 guesses · 100 pts" },
  { value: "MEDIUM", label: "Medium", detail: "3 min · 5 guesses · 200 pts" },
  { value: "HARD", label: "Hard", detail: "90 s · 3 guesses · 400 pts" },
];

export interface GameSession {
  id: string;
  // the host (player who created the game)
  userId: string | null;
  inviteCode: string;
  status: "ACTIVE" | "COMPLETED" | "ABANDONED";
  difficulty: Difficulty;
  puzzlesPerGame: number;
  score: number;
  totalPuzzles: number;
  solvedPuzzles: number;
  startedAt: string;
}

export interface Puzzle {
  id: string;
  questionUrl: string;
  status: "ACTIVE" | "SOLVED" | "FAILED" | "EXPIRED" | "SKIPPED";
  maxAttempts: number;
  attemptsUsed: number;
  expiresAt: string;
  createdAt: string;
  // came from the puzzle bank because the Banana API was down
  fromCache?: boolean;
  // my own guesses on this puzzle (race mode: everyone has their own)
  myAttemptsUsed?: number;
}

export interface AnswerResult {
  correct: boolean;
  message: string;
  attemptsUsed: number;
  attemptsRemaining: number;
  pointsAwarded: number;
  speedBonus: number;
  puzzleStatus: Puzzle["status"];
  gameFinished: boolean;
}

export interface Player {
  userId: string;
  displayName: string | null;
  isGuest: boolean;
  score: number;
  solvedCount: number;
  joinedAt: string;
  // only sent over the socket, the REST response doesn't know who's online
  online?: boolean;
}

export interface SessionDetails extends GameSession {
  completedAt: string | null;
  puzzles: Puzzle[];
  players: Player[];
}

async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  let response: Response;

  try {
    response = await fetch(`${API_BASE_URL}${path}`, {
      ...options,
      // send the httpOnly session cookie to the API (different port = cross-origin)
      credentials: "include",
      headers: {
        "Content-Type": "application/json",
        ...options.headers,
      },
    });
  } catch {
    // fetch only throws when there's no response at all (server down,
    // wifi off), "Failed to fetch" means nothing to a player
    throw new Error(
      "Can't reach the game server. Check your connection and try again.",
    );
  }

  if (response.status === 429) {
    throw new Error("You're going a bit fast, wait a moment and try again.");
  }

  // if the server sends back html or nothing (e.g. it crashed) don't blow up on .json()
  const result = (await response
    .json()
    .catch(() => null)) as ApiResponse<T> | null;

  if (!result) {
    throw new Error(`Server error (${response.status})`);
  }

  if (!response.ok || !result.success) {
    throw new Error(result.message || "Something went wrong");
  }

  return result.data;
}

export const gameApi = {
  createSession(difficulty: Difficulty): Promise<GameSession> {
    return request<GameSession>("/game/sessions", {
      method: "POST",
      body: JSON.stringify({ difficulty }),
    });
  },

  createPuzzle(sessionId: string): Promise<Puzzle> {
    return request<Puzzle>(
      `/game/sessions/${encodeURIComponent(sessionId)}/puzzles`,
      { method: "POST" },
    );
  },

  submitAnswer(puzzleId: string, answer: number): Promise<AnswerResult> {
    return request<AnswerResult>(
      `/game/puzzles/${encodeURIComponent(puzzleId)}/answer`,
      {
        method: "POST",
        body: JSON.stringify({ answer }),
      },
    );
  },

  skipPuzzle(
    puzzleId: string,
  ): Promise<{ message: string; sessionId: string }> {
    return request<{ message: string; sessionId: string }>(
      `/game/puzzles/${encodeURIComponent(puzzleId)}/skip`,
      { method: "POST" },
    );
  },

  // become a player of a game with its invite code (safe to call twice)
  joinByInvite(inviteCode: string): Promise<SessionDetails> {
    return request<SessionDetails>("/game/join", {
      method: "POST",
      body: JSON.stringify({ inviteCode }),
    });
  },

  // host only
  kickPlayer(sessionId: string, userId: string): Promise<null> {
    return request<null>(
      `/game/sessions/${encodeURIComponent(sessionId)}/players/${encodeURIComponent(userId)}`,
      { method: "DELETE" },
    );
  },

  // host only: old invite links stop working
  newInviteCode(sessionId: string): Promise<{ inviteCode: string }> {
    return request<{ inviteCode: string }>(
      `/game/sessions/${encodeURIComponent(sessionId)}/invite-code`,
      { method: "POST" },
    );
  },

  getSession(sessionId: string): Promise<SessionDetails> {
    return request<SessionDetails>(
      `/game/sessions/${encodeURIComponent(sessionId)}`,
    );
  },
};

export const authApi = {
  me(): Promise<User | null> {
    return request<User | null>("/auth/me");
  },

  guest(displayName: string): Promise<User> {
    return request<User>("/auth/guest", {
      method: "POST",
      body: JSON.stringify({ displayName }),
    });
  },

  register(input: {
    displayName?: string;
    email: string;
    password: string;
  }): Promise<User> {
    return request<User>("/auth/register", {
      method: "POST",
      body: JSON.stringify(input),
    });
  },

  login(email: string, password: string): Promise<User> {
    return request<User>("/auth/login", {
      method: "POST",
      body: JSON.stringify({ email, password }),
    });
  },

  verifyEmail(code: string): Promise<User> {
    return request<User>("/auth/verify-email", {
      method: "POST",
      body: JSON.stringify({ code }),
    });
  },

  resendVerification(): Promise<null> {
    return request<null>("/auth/resend-verification", { method: "POST" });
  },

  logout(): Promise<null> {
    return request<null>("/auth/logout", { method: "POST" });
  },

  forgotPassword(email: string): Promise<null> {
    return request<null>("/auth/forgot-password", {
      method: "POST",
      body: JSON.stringify({ email }),
    });
  },

  resetPassword(input: {
    email: string;
    code: string;
    password: string;
  }): Promise<User> {
    return request<User>("/auth/reset-password", {
      method: "POST",
      body: JSON.stringify(input),
    });
  },
};

export interface LeaderboardEntry {
  rank: number;
  userId: string;
  displayName: string;
  totalScore: number;
  puzzlesSolved: number;
  gamesPlayed: number;
}

export interface PlayerStats {
  userId: string;
  displayName: string | null;
  isGuest: boolean;
  verified: boolean;
  memberSince: string;
  gamesPlayed: number;
  totalScore: number;
  bestGameScore: number;
  puzzlesSolved: number;
  attempts: number;
  accuracy: number;
  // null for guests / unverified / no points yet
  rank: number | null;
}

export const playersApi = {
  leaderboard(limit = 10): Promise<LeaderboardEntry[]> {
    return request<LeaderboardEntry[]>(`/players/leaderboard?limit=${limit}`);
  },

  // pass "me" for the signed in player
  stats(userId: string): Promise<PlayerStats> {
    return request<PlayerStats>(`/players/${encodeURIComponent(userId)}/stats`);
  },
};
