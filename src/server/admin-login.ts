import {
  createHash,
  randomBytes,
  scryptSync,
  timingSafeEqual,
} from "crypto";
import { Db } from "mongodb";

/**
 * Everything about who may use /admin and the internal procedures lives in
 * the database, not in the host's environment, so it can be managed by
 * anyone who can reach the database (see scripts/set-admin-login.mjs and
 * scripts/admin-sign-in-link.mjs) without a trip to the hosting dashboard.
 *
 * Three ways in:
 * - a session cookie, set by signing in once on a device;
 * - a one-time sign-in link, which sets that cookie without a password;
 * - basic auth with the admin login, for scripts.
 *
 * Only hashes are stored: scrypt for the password, sha256 for session
 * tokens and link codes (both are long and random, so a fast hash is fine).
 */
const LOGIN_COLLECTION = "adminLogin";
const LOGIN_ID = "admin";
const SESSIONS = "adminSessions";
const LINKS = "adminSignInLinks";

export const SESSION_COOKIE = "soulector_admin";
const SESSION_DAYS = 90;

type AdminLoginDoc = {
  _id: string;
  username: string;
  salt: string;
  hash: string;
  updatedAt: Date;
};

type ExpiringDoc = { _id: string; createdAt: Date; expiresAt: Date };

function hashPassword(password: string, salt: string) {
  return scryptSync(password, salt, 64).toString("hex");
}

function sha256(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function safeEqual(a: string, b: string) {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/**
 * The stored admin login, or until one is stored, the
 * INTERNAL_AUTH_USERNAME / INTERNAL_AUTH_PASSWORD environment variables.
 */
export async function checkPassword(
  db: Db,
  username: string,
  password: string,
): Promise<boolean> {
  const stored = await db
    .collection<AdminLoginDoc>(LOGIN_COLLECTION)
    .findOne({ _id: LOGIN_ID });

  if (stored) {
    return (
      safeEqual(username, stored.username) &&
      safeEqual(hashPassword(password, stored.salt), stored.hash)
    );
  }

  const expectedUsername = process.env.INTERNAL_AUTH_USERNAME;
  const expectedPassword = process.env.INTERNAL_AUTH_PASSWORD;
  if (!expectedUsername || !expectedPassword) {
    console.warn(
      "No admin login in the database and INTERNAL_AUTH_USERNAME / INTERNAL_AUTH_PASSWORD are not set",
    );
    return false;
  }
  return (
    safeEqual(username, expectedUsername) &&
    safeEqual(password, expectedPassword)
  );
}

async function checkBasicAuth(db: Db, authHeader: string | undefined) {
  if (!authHeader?.startsWith("Basic ")) return false;
  const decoded = Buffer.from(authHeader.slice(6), "base64").toString("utf8");
  const colon = decoded.indexOf(":");
  if (colon < 0) return false;
  return checkPassword(db, decoded.slice(0, colon), decoded.slice(colon + 1));
}

export function readSessionToken(cookieHeader: string | undefined) {
  for (const part of (cookieHeader ?? "").split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0 && part.slice(0, eq).trim() === SESSION_COOKIE) {
      return decodeURIComponent(part.slice(eq + 1).trim()) || null;
    }
  }
  return null;
}

async function checkSession(db: Db, cookieHeader: string | undefined) {
  const token = readSessionToken(cookieHeader);
  if (!token) return false;
  const session = await db
    .collection<ExpiringDoc>(SESSIONS)
    .findOne({ _id: sha256(token), expiresAt: { $gt: new Date() } });
  return !!session;
}

export async function isAdminRequest(
  db: Db,
  headers: { authorization?: string; cookie?: string },
) {
  return (
    (await checkSession(db, headers.cookie)) ||
    (await checkBasicAuth(db, headers.authorization))
  );
}

/**
 * Why a request that failed isAdminRequest was turned away, worded for whoever
 * reads the 401: a person in /admin or a script's log. Expired sessions are
 * deleted by a TTL index, so an expired cookie looks the same as a signed-out one.
 */
export function whyNotAdmin(headers: { authorization?: string; cookie?: string }) {
  if (readSessionToken(headers.cookie)) {
    return `The ${SESSION_COOKIE} session has expired (they last ${SESSION_DAYS} days) or was signed out. Sign in again, or make a new one with scripts/admin-sign-in-link.mjs.`;
  }
  if (headers.authorization?.startsWith("Basic ")) {
    return "That admin login is wrong. Basic auth checks the login stored in the database (scripts/set-admin-login.mjs).";
  }
  return "Not signed in. Sign in at /admin, or send a session cookie made with scripts/admin-sign-in-link.mjs.";
}

export async function startSession(db: Db) {
  const token = randomBytes(32).toString("base64url");
  const now = new Date();
  await db.collection<ExpiringDoc>(SESSIONS).insertOne({
    _id: sha256(token),
    createdAt: now,
    expiresAt: new Date(now.getTime() + SESSION_DAYS * 24 * 60 * 60 * 1000),
  });
  return token;
}

export async function endSession(db: Db, cookieHeader: string | undefined) {
  const token = readSessionToken(cookieHeader);
  if (token) {
    await db.collection<ExpiringDoc>(SESSIONS).deleteOne({ _id: sha256(token) });
  }
}

/** Uses up a sign-in link. True only the first time, and only before it expires. */
export async function redeemSignInLink(db: Db, code: string) {
  const link = await db
    .collection<ExpiringDoc>(LINKS)
    .findOneAndDelete({ _id: sha256(code), expiresAt: { $gt: new Date() } });
  return !!link;
}

export function sessionCookie(token: string | null, secure: boolean) {
  return [
    `${SESSION_COOKIE}=${token ? encodeURIComponent(token) : ""}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${token ? SESSION_DAYS * 24 * 60 * 60 : 0}`,
    ...(secure ? ["Secure"] : []),
  ].join("; ");
}
