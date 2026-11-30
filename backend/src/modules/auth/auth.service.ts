// AI-assisted (Claude, Anthropic): auth service, reviewed and tested by me.
import {
  createHash,
  randomBytes,
  randomInt,
  timingSafeEqual,
} from "node:crypto";
import { Prisma } from "@prisma/client";
import { prisma } from "../../config/prisma";
import { hashPassword, verifyPassword } from "./password";
import { sendPasswordResetEmail, sendVerificationEmail } from "./mailer";

export const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

const EMAIL_CODE_TTL_MS = 15 * 60 * 1000;
const EMAIL_CODE_MAX_ATTEMPTS = 5;
const EMAIL_RESEND_COOLDOWN_MS = 60 * 1000;

// password reset codes use the same rules as the email verification code
const RESET_CODE_TTL_MS = 15 * 60 * 1000;
const RESET_CODE_MAX_ATTEMPTS = 5;
const RESET_COOLDOWN_MS = 60 * 1000;

export interface AuthUser {
  id: string;
  displayName: string | null;
  email: string | null;
  isGuest: boolean;
  role: "PLAYER" | "ADMIN";
  emailVerifiedAt: Date | null;
}

const userSelect = {
  id: true,
  displayName: true,
  email: true,
  isGuest: true,
  role: true,
  emailVerifiedAt: true,
} as const;

// Used when the email does not exist, so a failed login takes about the
// same time either way and nobody can guess which emails are registered.
let dummyHash: string | null = null;

// The raw token only lives in the cookie. The DB keeps a sha256 of it,
// so a leaked database dump can't be used to log in as anyone.
function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function cleanDisplayName(value: unknown): string {
  if (typeof value !== "string") throw new Error("INVALID_DISPLAY_NAME");

  const name = value.trim().replace(/\s+/g, " ");

  // 2-20 chars, letters numbers spaces _ and - only. Stops people putting
  // HTML or really long names in the lobby.
  if (!/^[\p{L}\p{N} _-]{2,20}$/u.test(name)) {
    throw new Error("INVALID_DISPLAY_NAME");
  }

  return name;
}

function cleanEmail(value: unknown): string {
  if (typeof value !== "string") throw new Error("INVALID_EMAIL");

  const email = value.trim().toLowerCase();

  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new Error("INVALID_EMAIL");
  }

  return email;
}

function checkPassword(value: unknown): string {
  // max length too, scrypt on a huge string is an easy way to burn CPU
  if (typeof value !== "string" || value.length < 8 || value.length > 128) {
    throw new Error("INVALID_PASSWORD");
  }

  return value;
}

export class AuthService {
  async createSession(userId: string) {
    const token = randomBytes(32).toString("base64url");

    await prisma.authSession.create({
      data: {
        tokenHash: hashToken(token),
        userId,
        expiresAt: new Date(Date.now() + SESSION_TTL_MS),
      },
    });

    return token;
  }

  async getUserFromToken(token: string | undefined): Promise<AuthUser | null> {
    if (!token) return null;

    const session = await prisma.authSession.findUnique({
      where: { tokenHash: hashToken(token) },
      select: { id: true, expiresAt: true, user: { select: userSelect } },
    });

    if (!session) return null;

    if (session.expiresAt.getTime() < Date.now()) {
      await prisma.authSession.deleteMany({ where: { id: session.id } });
      return null;
    }

    return session.user;
  }

  // Logout deletes the row, so the token is dead straight away.
  // (With a JWT we couldn't do this without keeping a blocklist.)
  async revokeSession(token: string | undefined) {
    if (!token) return;
    await prisma.authSession.deleteMany({
      where: { tokenHash: hashToken(token) },
    });
  }

  async createGuest(displayName: unknown) {
    const user = await prisma.user.create({
      data: { displayName: cleanDisplayName(displayName), isGuest: true },
      select: userSelect,
    });

    return { user, token: await this.createSession(user.id) };
  }

  /**
   * Register with email + password. If the person is already playing as a
   * guest we upgrade that same user row, so their games stay with them.
   */
  async register(
    input: { displayName?: unknown; email?: unknown; password?: unknown },
    currentUser: AuthUser | null,
  ) {
    const email = cleanEmail(input.email);
    const password = checkPassword(input.password);
    const passwordHash = await hashPassword(password);

    const upgradeGuest = currentUser?.isGuest === true;
    const displayName =
      input.displayName === undefined && upgradeGuest
        ? currentUser.displayName
        : cleanDisplayName(input.displayName);

    try {
      const data = { email, passwordHash, displayName, isGuest: false };

      const user = upgradeGuest
        ? await prisma.user.update({
            where: { id: currentUser.id },
            data,
            select: userSelect,
          })
        : await prisma.user.create({ data, select: userSelect });

      // the old guest token gets replaced by a new one
      if (upgradeGuest) {
        await prisma.authSession.deleteMany({ where: { userId: user.id } });
      }

      const token = await this.createSession(user.id);

      // A failed email shouldn't fail the whole sign up, the account is
      // already made. The player can press "resend" on the verify screen.
      try {
        await this.sendVerificationCode(user.id, email, user.displayName);
      } catch (mailError) {
        console.error("Verification email failed:", mailError);
      }

      return { user, token };
    } catch (error) {
      // unique constraint on email
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === "P2002"
      ) {
        throw new Error("EMAIL_TAKEN");
      }
      throw error;
    }
  }

  async login(input: { email?: unknown; password?: unknown }) {
    if (typeof input.email !== "string" || typeof input.password !== "string") {
      throw new Error("INVALID_CREDENTIALS");
    }

    const user = await prisma.user.findUnique({
      where: { email: input.email.trim().toLowerCase() },
      select: { ...userSelect, passwordHash: true },
    });

    if (!user?.passwordHash) {
      dummyHash ??= await hashPassword("not-a-real-password");
      await verifyPassword(input.password, dummyHash);
      throw new Error("INVALID_CREDENTIALS");
    }

    const ok = await verifyPassword(input.password, user.passwordHash);

    // same error for wrong email and wrong password on purpose
    if (!ok) throw new Error("INVALID_CREDENTIALS");

    const { passwordHash: _hash, ...safeUser } = user;

    return { user: safeUser, token: await this.createSession(user.id) };
  }

  /**
   * Makes a new 6 digit code, saves its hash and emails it. Any older code
   * stops working because its hash gets overwritten.
   */
  private async sendVerificationCode(
    userId: string,
    email: string,
    displayName: string | null,
  ) {
    // randomInt uses crypto randomness, Math.random would be guessable
    const code = randomInt(0, 1_000_000).toString().padStart(6, "0");

    await prisma.user.update({
      where: { id: userId },
      data: {
        emailCodeHash: hashToken(code),
        emailCodeExpiresAt: new Date(Date.now() + EMAIL_CODE_TTL_MS),
        emailCodeSentAt: new Date(),
        emailCodeAttempts: 0,
      },
    });

    await sendVerificationEmail(email, displayName, code);
  }

  async resendVerification(currentUser: AuthUser) {
    const user = await prisma.user.findUnique({
      where: { id: currentUser.id },
      select: { email: true, emailVerifiedAt: true, emailCodeSentAt: true },
    });

    if (!user?.email) throw new Error("NO_EMAIL");
    if (user.emailVerifiedAt) throw new Error("ALREADY_VERIFIED");

    // stops someone using us to spam an inbox
    if (
      user.emailCodeSentAt &&
      Date.now() - user.emailCodeSentAt.getTime() < EMAIL_RESEND_COOLDOWN_MS
    ) {
      throw new Error("RESEND_TOO_SOON");
    }

    try {
      await this.sendVerificationCode(
        currentUser.id,
        user.email,
        currentUser.displayName,
      );
    } catch (error) {
      console.error("Verification email failed:", error);
      throw new Error("EMAIL_SEND_FAILED");
    }
  }

  async verifyEmail(currentUser: AuthUser, code: unknown) {
    if (typeof code !== "string" || !/^\d{6}$/.test(code.trim())) {
      throw new Error("INVALID_CODE");
    }

    const user = await prisma.user.findUnique({
      where: { id: currentUser.id },
      select: {
        emailVerifiedAt: true,
        emailCodeHash: true,
        emailCodeExpiresAt: true,
        emailCodeAttempts: true,
      },
    });

    if (!user) throw new Error("INVALID_CODE");
    if (user.emailVerifiedAt) throw new Error("ALREADY_VERIFIED");

    if (
      !user.emailCodeHash ||
      !user.emailCodeExpiresAt ||
      user.emailCodeExpiresAt.getTime() < Date.now()
    ) {
      throw new Error("CODE_EXPIRED");
    }

    // 1 in a million per guess, and only 5 guesses per code
    if (user.emailCodeAttempts >= EMAIL_CODE_MAX_ATTEMPTS) {
      throw new Error("TOO_MANY_CODE_ATTEMPTS");
    }

    const matches = timingSafeEqual(
      Buffer.from(hashToken(code.trim())),
      Buffer.from(user.emailCodeHash),
    );

    if (!matches) {
      await prisma.user.update({
        where: { id: currentUser.id },
        data: { emailCodeAttempts: { increment: 1 } },
      });
      throw new Error("INVALID_CODE");
    }

    return prisma.user.update({
      where: { id: currentUser.id },
      data: {
        emailVerifiedAt: new Date(),
        // used up, clear it so it can't be used again
        emailCodeHash: null,
        emailCodeExpiresAt: null,
        emailCodeAttempts: 0,
      },
      select: userSelect,
    });
  }

  /**
   * "Forgot password", step 1. Emails a 6 digit reset code if the email
   * belongs to an account with a password.
   *
   * It never says whether the email exists: the controller always answers
   * "if an account exists we sent a code". The email is sent without
   * waiting for it, so the response time is the same either way too.
   */
  async requestPasswordReset(emailInput: unknown) {
    const email = cleanEmail(emailInput);

    const user = await prisma.user.findUnique({
      where: { email },
      select: {
        id: true,
        displayName: true,
        passwordHash: true,
        resetCodeSentAt: true,
      },
    });

    if (!user?.passwordHash) return;

    // one code a minute per account, stops someone flooding an inbox
    if (
      user.resetCodeSentAt &&
      Date.now() - user.resetCodeSentAt.getTime() < RESET_COOLDOWN_MS
    ) {
      return;
    }

    const code = randomInt(0, 1_000_000).toString().padStart(6, "0");

    await prisma.user.update({
      where: { id: user.id },
      data: {
        resetCodeHash: hashToken(code),
        resetCodeExpiresAt: new Date(Date.now() + RESET_CODE_TTL_MS),
        resetCodeSentAt: new Date(),
        resetCodeAttempts: 0,
      },
    });

    sendPasswordResetEmail(email, user.displayName, code).catch((error) =>
      console.error("Password reset email failed:", error),
    );
  }

  /**
   * "Forgot password", step 2. Checks the code and sets the new password.
   *
   * Every failure gives the same RESET_CODE_INVALID error (unknown email,
   * wrong code, expired, too many tries), so it can't be used to find out
   * which emails have accounts. On success every old session is deleted,
   * so anyone who was signed in with the old password is signed out.
   */
  async resetPassword(input: {
    email?: unknown;
    code?: unknown;
    password?: unknown;
  }) {
    const password = checkPassword(input.password);

    if (
      typeof input.email !== "string" ||
      typeof input.code !== "string" ||
      !/^\d{6}$/.test(input.code.trim())
    ) {
      throw new Error("RESET_CODE_INVALID");
    }

    const user = await prisma.user.findUnique({
      where: { email: input.email.trim().toLowerCase() },
      select: { id: true, resetCodeHash: true, resetCodeExpiresAt: true },
    });

    if (
      !user?.resetCodeHash ||
      !user.resetCodeExpiresAt ||
      user.resetCodeExpiresAt.getTime() < Date.now()
    ) {
      throw new Error("RESET_CODE_INVALID");
    }

    // Count the guess first, in one UPDATE with the limit in the WHERE.
    // Ten guesses sent at the same moment can't all slip past the limit.
    const counted = await prisma.user.updateMany({
      where: { id: user.id, resetCodeAttempts: { lt: RESET_CODE_MAX_ATTEMPTS } },
      data: { resetCodeAttempts: { increment: 1 } },
    });

    if (counted.count === 0) throw new Error("RESET_CODE_INVALID");

    const matches = timingSafeEqual(
      Buffer.from(hashToken(input.code.trim())),
      Buffer.from(user.resetCodeHash),
    );

    if (!matches) throw new Error("RESET_CODE_INVALID");

    const passwordHash = await hashPassword(password);

    const updated = await prisma.$transaction(async (tx) => {
      // only succeeds if the code is still the one we checked, so a code
      // can be used once, even by two requests at the same time
      const used = await tx.user.updateMany({
        where: { id: user.id, resetCodeHash: user.resetCodeHash },
        data: {
          passwordHash,
          resetCodeHash: null,
          resetCodeExpiresAt: null,
          resetCodeAttempts: 0,
        },
      });

      if (used.count === 0) throw new Error("RESET_CODE_INVALID");

      // sign out everywhere: a stolen session dies with the old password
      await tx.authSession.deleteMany({ where: { userId: user.id } });

      // getting the code proves they own the inbox, so the email counts
      // as verified (only sets it if it wasn't already)
      await tx.user.updateMany({
        where: { id: user.id, emailVerifiedAt: null },
        data: { emailVerifiedAt: new Date() },
      });

      return tx.user.findUniqueOrThrow({
        where: { id: user.id },
        select: userSelect,
      });
    });

    return { user: updated, token: await this.createSession(user.id) };
  }
}

export const authService = new AuthService();
