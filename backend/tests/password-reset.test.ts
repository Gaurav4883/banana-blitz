// AI-assisted (Claude, Anthropic): password reset tests with supertest, reviewed by me.
//
// Runs against the real app and database (docker compose up first), like
// api.test.ts. Its own file so it gets its own rate limiter.
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// catch the code instead of emailing it
const sentCodes: string[] = [];
vi.mock("../src/modules/auth/mailer", () => ({
  sendVerificationEmail: vi.fn().mockResolvedValue(undefined),
  sendPasswordResetEmail: vi.fn(
    async (_to: string, _name: string | null, code: string) => {
      sentCodes.push(code);
    },
  ),
}));

import app from "../src/app";
import { prisma } from "../src/config/prisma";

const api = request(app);
const run = Date.now().toString(36);
const email = `reset${run}@example.test`;
let oldCookie: string[];

beforeAll(async () => {
  const res = await api
    .post("/api/v1/auth/register")
    .send({ displayName: "Resetter", email, password: "old-password" });
  expect(res.status).toBe(201);
  oldCookie = res.headers["set-cookie"] as unknown as string[];
});

afterAll(async () => {
  await prisma.user.deleteMany({ where: { email } });
  await prisma.$disconnect();
});

describe("password reset", () => {
  it("answers the same for a known and an unknown email", async () => {
    const known = await api
      .post("/api/v1/auth/forgot-password")
      .send({ email });
    const unknown = await api
      .post("/api/v1/auth/forgot-password")
      .send({ email: `nobody${run}@example.test` });

    expect(known.status).toBe(200);
    expect(unknown.status).toBe(200);
    expect(known.body.message).toBe(unknown.body.message);
    // only the real account got a code
    expect(sentCodes).toHaveLength(1);
  });

  it("stores only a hash of the code", async () => {
    const user = await prisma.user.findUniqueOrThrow({ where: { email } });
    expect(user.resetCodeHash).toBeTruthy();
    expect(user.resetCodeHash).not.toBe(sentCodes[0]);
  });

  it("a wrong code fails with the same message as an unknown email", async () => {
    const wrongCode = sentCodes[0] === "000000" ? "111111" : "000000";

    const wrong = await api
      .post("/api/v1/auth/reset-password")
      .send({ email, code: wrongCode, password: "new-password" });
    const unknown = await api
      .post("/api/v1/auth/reset-password")
      .send({
        email: `nobody${run}@example.test`,
        code: "123456",
        password: "new-password",
      });

    expect(wrong.status).toBe(400);
    expect(unknown.status).toBe(400);
    expect(wrong.body.message).toBe(unknown.body.message);
  });

  it("the right code changes the password and signs out old sessions", async () => {
    const res = await api
      .post("/api/v1/auth/reset-password")
      .send({ email, code: sentCodes[0], password: "new-password" });

    expect(res.status).toBe(200);
    expect(JSON.stringify(res.body)).not.toMatch(/passwordHash|new-password/);
    // getting the code by email proves they own the inbox
    expect(res.body.data.emailVerifiedAt).not.toBeNull();

    // the session from before the reset is dead
    const me = await api.get("/api/v1/auth/me").set("Cookie", oldCookie);
    expect(me.body.data).toBeNull();

    const oldLogin = await api
      .post("/api/v1/auth/login")
      .send({ email, password: "old-password" });
    expect(oldLogin.status).toBe(401);

    const newLogin = await api
      .post("/api/v1/auth/login")
      .send({ email, password: "new-password" });
    expect(newLogin.status).toBe(200);
  });

  it("a code works only once", async () => {
    const again = await api
      .post("/api/v1/auth/reset-password")
      .send({ email, code: sentCodes[0], password: "another-password" });
    expect(again.status).toBe(400);
  });

  it("stops after 5 wrong guesses, even with the right code", async () => {
    // wait out the 1 minute resend cooldown by moving the sent time back
    await prisma.user.update({
      where: { email },
      data: { resetCodeSentAt: new Date(Date.now() - 2 * 60 * 1000) },
    });
    await api.post("/api/v1/auth/forgot-password").send({ email });
    const code = sentCodes[1];
    const wrongCode = code === "000000" ? "111111" : "000000";

    // five guesses sent at the same time, the limit must still hold
    await Promise.all(
      Array.from({ length: 5 }, () =>
        api
          .post("/api/v1/auth/reset-password")
          .send({ email, code: wrongCode, password: "new-password-2" }),
      ),
    );

    const right = await api
      .post("/api/v1/auth/reset-password")
      .send({ email, code, password: "new-password-2" });
    expect(right.status).toBe(400);
  });
});
