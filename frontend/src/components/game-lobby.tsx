// Partly AI-assisted (Claude, Anthropic): player list, race mode, invite links and reconnect UI, host controls, reviewed by me.
"use client";

import { useEffect, useRef, useState } from "react";
import { socket } from "@/lib/socket";
import { gameApi } from "@/lib/api";
import PlayerStatsCard from "@/components/player-stats";

import type { Puzzle, AnswerResult, Player } from "@/lib/api";

export interface SharedAnswerUpdate {
  puzzleId: string;
  result: AnswerResult;
  puzzleStatus: Puzzle["status"];
  player: { userId: string; displayName: string | null };
  session: {
    id: string;
    score: number;
    totalPuzzles: number;
    solvedPuzzles: number;
  };
}

interface GameLobbyProps {
  sessionId: string;
  inviteCode: string;
  // the host sees "New code" and a Kick button next to each player
  isHost: boolean;
  onInviteCodeChanged: (inviteCode: string) => void;
  // the host removed me: the page goes back to the dashboard
  onKicked: () => void;
  onPuzzleUpdated: (puzzle: Puzzle) => void;
  onAnswerUpdated: (update: SharedAnswerUpdate) => void;
  onPuzzleSkipped: (puzzleId: string) => void;
  onPlayersUpdated: (players: Player[]) => void;
  onGameFinished: (players: Player[]) => void;
  // so the page can show a "reconnecting" banner
  onConnectionChange: (connected: boolean) => void;
  // socket came back after a drop, events may have been missed
  onReconnected: () => void;
  players: Player[];
  currentUserId: string;
}

export default function GameLobby({
  sessionId,
  inviteCode,
  isHost,
  onInviteCodeChanged,
  onKicked,
  onPuzzleUpdated,
  onAnswerUpdated,
  onPuzzleSkipped,
  onPlayersUpdated,
  onGameFinished,
  onConnectionChange,
  onReconnected,
  players,
  currentUserId,
}: GameLobbyProps) {
  const [copied, setCopied] = useState(false);
  // which player's stats are open in the list (click a name to toggle)
  const [selectedPlayer, setSelectedPlayer] = useState<string | null>(null);
  // start from the socket's real state instead of setting it in the effect
  const [connected, setConnected] = useState(() => socket.connected);
  const [joined, setJoined] = useState(false);
  const [playerCount, setPlayerCount] = useState(0);
  const [notification, setNotification] = useState("");
  const [hostBusy, setHostBusy] = useState(false);

  // The socket listeners below are set up once per game. Keeping the
  // callbacks in a ref means they always call the latest version from the
  // page without having to unsubscribe and resubscribe every render.
  const callbacks = useRef({
    onPuzzleUpdated,
    onAnswerUpdated,
    onPuzzleSkipped,
    onPlayersUpdated,
    onGameFinished,
    onConnectionChange,
    onReconnected,
    onInviteCodeChanged,
    onKicked,
  });

  useEffect(() => {
    callbacks.current = {
      onInviteCodeChanged,
      onKicked,
      onPuzzleUpdated,
      onAnswerUpdated,
      onPuzzleSkipped,
      onPlayersUpdated,
      onGameFinished,
      onConnectionChange,
      onReconnected,
    };
  });

  useEffect(() => {
    const handlePuzzleUpdated = (data: Puzzle) => {
      callbacks.current.onPuzzleUpdated(data);
      setNotification("A new puzzle is available.");
    };

    const handleAnswerUpdated = (data: SharedAnswerUpdate) => {
      callbacks.current.onAnswerUpdated(data);
    };

    const handlePuzzleSkipped = (data: {
      puzzleId: string;
      displayName?: string | null;
    }) => {
      callbacks.current.onPuzzleSkipped(data.puzzleId);
      setNotification(`${data.displayName ?? "Someone"} skipped the puzzle.`);
    };

    const handlePlayers = (data: { sessionId: string; players: Player[] }) => {
      if (data.sessionId === sessionId)
        callbacks.current.onPlayersUpdated(data.players);
    };

    // the host made a new code, everyone's "Copy link" uses it from now on
    const handleInviteCode = (data: { sessionId: string; inviteCode: string }) => {
      if (data.sessionId !== sessionId) return;
      callbacks.current.onInviteCodeChanged(data.inviteCode);
      setNotification("The host made a new invite code. Old links no longer work.");
    };

    // only sent to the kicked player's own sockets
    const handleKicked = (data: { sessionId: string }) => {
      if (data.sessionId === sessionId) callbacks.current.onKicked();
    };

    const handleFinished = (data: { sessionId: string; players: Player[] }) => {
      if (data.sessionId === sessionId) {
        callbacks.current.onGameFinished(data.players);
        setNotification("Game over!");
      }
    };

    // Socket.IO reconnects by itself, but the server forgets which rooms we
    // were in, so every (re)connect has to join the room again. If it's not
    // the first connect we also reload the game, anything that happened
    // while we were offline (answers, new puzzle, game over) was missed.
    let hasConnectedBefore = false;

    const joinRoom = () => {
      setConnected(true);
      callbacks.current.onConnectionChange(true);
      socket.emit("game:join", { sessionId });

      if (hasConnectedBefore) callbacks.current.onReconnected();
      hasConnectedBefore = true;
    };

    const handleDisconnect = () => {
      setConnected(false);
      callbacks.current.onConnectionChange(false);
      setJoined(false);
      setPlayerCount(0);
    };

    const handleJoined = (data: { sessionId: string; message: string }) => {
      if (data.sessionId !== sessionId) return;

      setJoined(true);
      setNotification(data.message);
    };

    const handleError = (data: { message: string }) => {
      setJoined(false);
      setNotification(data.message);
    };

    const handlePlayerCount = (data: {
      sessionId: string;
      playerCount: number;
    }) => {
      if (data.sessionId === sessionId) {
        setPlayerCount(data.playerCount);
      }
    };

    const handlePlayerJoined = (data: {
      sessionId: string;
      displayName?: string | null;
    }) => {
      if (data.sessionId === sessionId) {
        setNotification(`${data.displayName ?? "A player"} joined the game.`);
      }
    };

    const handlePlayerLeft = (data: {
      sessionId: string;
      displayName?: string | null;
    }) => {
      if (data.sessionId === sessionId) {
        setNotification(`${data.displayName ?? "A player"} left the game.`);
      }
    };

    // server refuses the handshake if the session cookie is missing/expired
    const handleConnectError = (err: Error) => {
      setConnected(false);
      setNotification(
        err.message === "UNAUTHORIZED"
          ? "Your session expired, please sign in again."
          : "Can't reach the game server, retrying...",
      );
    };

    socket.on("connect", joinRoom);
    socket.on("disconnect", handleDisconnect);
    socket.on("connect_error", handleConnectError);
    socket.on("game:joined", handleJoined);
    socket.on("game:error", handleError);
    socket.on("game:player-count", handlePlayerCount);
    socket.on("game:player-joined", handlePlayerJoined);
    socket.on("game:player-left", handlePlayerLeft);
    socket.on("game:puzzle-updated", handlePuzzleUpdated);
    socket.on("game:answer-updated", handleAnswerUpdated);
    socket.on("game:puzzle-skipped", handlePuzzleSkipped);
    socket.on("game:players", handlePlayers);
    socket.on("game:finished", handleFinished);
    socket.on("game:invite-code", handleInviteCode);
    socket.on("game:kicked", handleKicked);

    if (socket.connected) {
      joinRoom();
    } else {
      socket.connect();
    }

    return () => {
      socket.emit("game:leave", { sessionId });

      socket.off("connect", joinRoom);
      socket.off("disconnect", handleDisconnect);
      socket.off("connect_error", handleConnectError);
      socket.off("game:joined", handleJoined);
      socket.off("game:error", handleError);
      socket.off("game:player-count", handlePlayerCount);
      socket.off("game:player-joined", handlePlayerJoined);
      socket.off("game:player-left", handlePlayerLeft);
      socket.off("game:puzzle-updated", handlePuzzleUpdated);
      socket.off("game:answer-updated", handleAnswerUpdated);
      socket.off("game:puzzle-skipped", handlePuzzleSkipped);
      socket.off("game:players", handlePlayers);
      socket.off("game:finished", handleFinished);
      socket.off("game:invite-code", handleInviteCode);
      socket.off("game:kicked", handleKicked);

      socket.disconnect();
    };
  }, [sessionId]);

  // Host actions go through REST like every other change. The server then
  // sends the socket events (game:invite-code, game:kicked, game:players).
  const runHostAction = async (action: () => Promise<unknown>) => {
    setHostBusy(true);
    try {
      await action();
    } catch (err) {
      setNotification(err instanceof Error ? err.message : "That didn't work");
    } finally {
      setHostBusy(false);
    }
  };

  const kick = (player: Player) => {
    const name = player.displayName ?? "this player";
    if (!window.confirm(`Remove ${name} from the game? They can't come back.`)) {
      return;
    }
    void runHostAction(async () => {
      await gameApi.kickPlayer(sessionId, player.userId);
      setNotification(`${name} was removed.`);
    });
  };

  const newCode = () =>
    void runHostAction(async () => {
      const { inviteCode: code } = await gameApi.newInviteCode(sessionId);
      callbacks.current.onInviteCodeChanged(code);
    });

  const copyInviteLink = async () => {
    try {
      // the link joins straight away (page reads ?invite=)
      await navigator.clipboard.writeText(
        `${window.location.origin}/?invite=${encodeURIComponent(inviteCode)}`,
      );
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // clipboard can be blocked (e.g. not https), the code is still visible
    }
  };

  return (
    <section className="rounded-xl border border-slate-800 bg-slate-900 p-4">
      <div className="flex items-center justify-between gap-3">
        <h2 className="font-semibold text-white">Lobby</h2>

        <span
          className={`rounded-full px-3 py-1 text-xs font-semibold ${
            connected
              ? "bg-green-950 text-green-300"
              : "bg-yellow-950 text-yellow-300"
          }`}
        >
          {connected ? (joined ? "Live" : "Joining...") : "Connecting..."}
        </span>
      </div>

      <div className="mt-4 rounded-lg bg-slate-800 p-3">
        <p className="text-xs text-slate-400">
          Invite code (or copy the link and send it)
        </p>
        <div className="mt-1 flex items-center gap-2">
          <code className="min-w-0 flex-1 truncate font-mono text-lg tracking-widest text-white">
            {inviteCode}
          </code>
          <button
            onClick={() => void copyInviteLink()}
            className="shrink-0 rounded-md bg-slate-700 px-2 py-1 text-xs text-slate-200 hover:bg-slate-600"
          >
            {copied ? "Copied!" : "Copy link"}
          </button>
          {isHost && (
            <button
              onClick={newCode}
              disabled={hostBusy}
              title="Old links stop working, players already here stay"
              className="shrink-0 rounded-md bg-slate-700 px-2 py-1 text-xs text-slate-200 hover:bg-slate-600 disabled:opacity-50"
            >
              New code
            </button>
          )}
        </div>
      </div>

      <div className="mt-4">
        <p className="mb-2 text-xs uppercase tracking-wider text-slate-500">
          Players ({playerCount} online)
        </p>

        <ul className="space-y-2">
          {players.map((player, index) => (
            <li key={player.userId} className="relative">
              <button
                type="button"
                onClick={() =>
                  setSelectedPlayer((current) =>
                    current === player.userId ? null : player.userId,
                  )
                }
                aria-expanded={selectedPlayer === player.userId}
                title="Show player stats"
                className={`flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left transition hover:brightness-125 ${
                  player.userId === currentUserId
                    ? "bg-yellow-400/10 ring-1 ring-yellow-400/40"
                    : "bg-slate-800"
                }`}
              >
                <span className="w-4 text-xs text-slate-500">{index + 1}</span>
                <span
                  title={player.online ? "Online" : "Away"}
                  className={`h-2 w-2 shrink-0 rounded-full ${
                    player.online ? "bg-green-400" : "bg-slate-600"
                  }`}
                />
                <span className="min-w-0 flex-1 truncate text-sm text-white">
                  {player.displayName ?? "Player"}
                  {player.userId === currentUserId && (
                    <span className="text-slate-400"> (you)</span>
                  )}
                  {player.isGuest && (
                    <span className="ml-1 text-xs text-slate-500">guest</span>
                  )}
                </span>
                <span
                  className={`text-sm font-bold text-yellow-400 ${
                    isHost && player.userId !== currentUserId ? "mr-14" : ""
                  }`}
                >
                  {player.score}
                </span>
              </button>

              {/* a sibling of the row button, a button can't hold a button */}
              {isHost && player.userId !== currentUserId && (
                <button
                  type="button"
                  onClick={() => kick(player)}
                  disabled={hostBusy}
                  aria-label={`Kick ${player.displayName ?? "player"}`}
                  className="absolute right-2 top-1.5 rounded-md border border-red-800 px-2 py-0.5 text-xs text-red-300 hover:bg-red-950 disabled:opacity-50"
                >
                  Kick
                </button>
              )}

              {selectedPlayer === player.userId && (
                <PlayerStatsCard userId={player.userId} compact />
              )}
            </li>
          ))}
        </ul>
      </div>

      {notification && (
        <p role="status" className="mt-3 text-sm text-slate-300">
          {notification}
        </p>
      )}
    </section>
  );
}
