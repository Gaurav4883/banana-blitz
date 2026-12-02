// AI-assisted (Claude, Anthropic): event bus tests, reviewed by me.
import { describe, expect, it, vi } from "vitest";
import { gameEvents } from "../src/events/game-events";

describe("game event bus", () => {
  it("delivers the payload to every subscriber", () => {
    const first = vi.fn();
    const second = vi.fn();
    gameEvents.subscribe("invite.rotated", first);
    gameEvents.subscribe("invite.rotated", second);

    gameEvents.publish("invite.rotated", { sessionId: "s1", inviteCode: "ABCD2345" });

    expect(first).toHaveBeenCalledWith({ sessionId: "s1", inviteCode: "ABCD2345" });
    expect(second).toHaveBeenCalledTimes(1);
  });

  it("a failing listener doesn't break the publisher or other listeners", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const after = vi.fn();
    gameEvents.subscribe("player.kicked", () => {
      throw new Error("socket gone");
    });
    gameEvents.subscribe("player.kicked", async () => {
      throw new Error("async socket gone");
    });
    gameEvents.subscribe("player.kicked", after);

    expect(() =>
      gameEvents.publish("player.kicked", { sessionId: "s1", userId: "u1" }),
    ).not.toThrow();
    expect(after).toHaveBeenCalledTimes(1);

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(logged).toHaveBeenCalledTimes(2);
    logged.mockRestore();
  });
});
