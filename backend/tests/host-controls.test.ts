// AI-assisted (Claude, Anthropic): host controls tests with supertest, reviewed by me.
//
// Kick and invite code rules, end to end against the real app and database
// (docker compose up first). Its own file so it gets its own rate limiters.
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import app from "../src/app";
import { prisma } from "../src/config/prisma";

const api = request(app);
const run = Date.now().toString(36).slice(-4);
const userIds: string[] = [];
let sessionId: string;
let inviteCode: string;

type Player = { cookie: string[]; id: string };
let host: Player;
let friend: Player;
let other: Player;

async function guest(name: string): Promise<Player> {
  const res = await api
    .post("/api/v1/auth/guest")
    .send({ displayName: `${name}${run}` });
  expect(res.status).toBe(201);
  userIds.push(res.body.data.id);
  return {
    cookie: res.headers["set-cookie"] as unknown as string[],
    id: res.body.data.id,
  };
}

const join = (player: Player, code: string) =>
  api
    .post("/api/v1/game/join")
    .set("Cookie", player.cookie)
    .send({ inviteCode: code });

beforeAll(async () => {
  host = await guest("Host");
  friend = await guest("Friend");
  other = await guest("Other");

  const created = await api
    .post("/api/v1/game/sessions")
    .set("Cookie", host.cookie)
    .send({});
  expect(created.status).toBe(201);
  sessionId = created.body.data.id;
  inviteCode = created.body.data.inviteCode;
  expect(created.body.data.userId).toBe(host.id);

  expect((await join(friend, inviteCode)).status).toBe(200);
  expect((await join(other, inviteCode)).status).toBe(200);
});

afterAll(async () => {
  await prisma.gameSession.deleteMany({ where: { id: sessionId } });
  await prisma.user.deleteMany({ where: { id: { in: userIds } } });
  await prisma.$disconnect();
});

describe("invite codes", () => {
  it("are 8 characters with no look-alike letters", () => {
    expect(inviteCode).toMatch(/^[A-HJ-NP-Z2-9]{8}$/);
  });

  it("a wrong code gets 404", async () => {
    expect((await join(friend, "ZZZZ2222")).status).toBe(404);
    expect((await join(friend, "nope")).status).toBe(404);
  });

  it("only the host can make a new code", async () => {
    const res = await api
      .post(`/api/v1/game/sessions/${sessionId}/invite-code`)
      .set("Cookie", friend.cookie);
    expect(res.status).toBe(403);
  });

  it("a new code stops the old one; players already in stay", async () => {
    const res = await api
      .post(`/api/v1/game/sessions/${sessionId}/invite-code`)
      .set("Cookie", host.cookie);
    expect(res.status).toBe(200);
    expect(res.body.data.inviteCode).not.toBe(inviteCode);

    const late = await guest("Late");
    expect((await join(late, inviteCode)).status).toBe(404);

    inviteCode = res.body.data.inviteCode;
    expect((await join(late, inviteCode)).status).toBe(200);

    const stillIn = await api
      .get(`/api/v1/game/sessions/${sessionId}`)
      .set("Cookie", friend.cookie);
    expect(stillIn.status).toBe(200);
  });
});

describe("kicking a player", () => {
  const kick = (by: Player, target: string) =>
    api
      .delete(`/api/v1/game/sessions/${sessionId}/players/${target}`)
      .set("Cookie", by.cookie);

  it("only the host can kick", async () => {
    expect((await kick(friend, other.id)).status).toBe(403);
  });

  it("the host can't kick themselves", async () => {
    expect((await kick(host, host.id)).status).toBe(400);
  });

  it("a kicked player loses access and can't rejoin with any code", async () => {
    expect((await kick(host, friend.id)).status).toBe(200);

    const read = await api
      .get(`/api/v1/game/sessions/${sessionId}`)
      .set("Cookie", friend.cookie);
    expect(read.status).toBe(403);

    // even with a fresh code
    const fresh = await api
      .post(`/api/v1/game/sessions/${sessionId}/invite-code`)
      .set("Cookie", host.cookie);
    const rejoin = await join(friend, fresh.body.data.inviteCode);
    expect(rejoin.status).toBe(403);
  });

  it("kicking someone who isn't in the game gets 404", async () => {
    expect((await kick(host, friend.id)).status).toBe(404);
  });
});
