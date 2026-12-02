// AI-assisted (Claude, Anthropic): in-process event bus for game events, reviewed by me.
//
// The game module says WHAT happened ("an answer was submitted", "a player
// was kicked"). It doesn't know who listens. The Socket.IO layer subscribes
// and decides HOW to tell the browsers. This is the observer (publish /
// subscribe) pattern, built on Node's own EventEmitter.
//
// Before this, the game controller imported the socket module and called
// emit functions directly, so the HTTP side and the real-time side were tied
// together both ways. Now the game module depends on nothing but this bus,
// and a new listener (an audit log, a second transport) needs no change to
// the game code.
import { EventEmitter } from "node:events";

/** Every game event and the data that comes with it (past tense: it already happened). */
export interface GameEvents {
  "puzzle.created": { sessionId: string; puzzle: unknown };
  "answer.submitted": {
    sessionId: string;
    // what every browser in the room is told
    update: unknown;
    correct: boolean;
  };
  "puzzle.skipped": {
    sessionId: string;
    puzzleId: string;
    displayName: string | null;
  };
  "game.finished": { sessionId: string };
  "player.joined": { sessionId: string; userId: string };
  "player.kicked": { sessionId: string; userId: string };
  "invite.rotated": { sessionId: string; inviteCode: string };
}

type EventName = keyof GameEvents;
type Listener<K extends EventName> = (
  payload: GameEvents[K],
) => void | Promise<void>;

class GameEventBus {
  private emitter = new EventEmitter();

  publish<K extends EventName>(name: K, payload: GameEvents[K]) {
    this.emitter.emit(name, payload);
  }

  /**
   * A failing listener only logs: telling the browsers is best effort and
   * must never undo or fail the request that already changed the database.
   */
  subscribe<K extends EventName>(name: K, listener: Listener<K>) {
    this.emitter.on(name, (payload: GameEvents[K]) => {
      try {
        Promise.resolve(listener(payload)).catch((error) =>
          console.error(`Listener for ${name} failed:`, error),
        );
      } catch (error) {
        console.error(`Listener for ${name} failed:`, error);
      }
    });
  }
}

export const gameEvents = new GameEventBus();
