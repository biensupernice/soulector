import { scryptSync, timingSafeEqual } from "crypto";
import { Db } from "mongodb";

/**
 * The admin login lives in the database, not in the host's environment, so
 * it can be set or changed by anyone who can reach the database (see
 * scripts/set-admin-login.mjs) without a trip to the hosting dashboard.
 *
 * Only a salted scrypt hash is stored. Until a login has been stored, the
 * INTERNAL_AUTH_USERNAME / INTERNAL_AUTH_PASSWORD environment variables are
 * used instead; once one exists, it replaces them.
 */
const COLLECTION = "adminLogin";
const DOC_ID = "admin";

type AdminLoginDoc = {
  _id: string;
  username: string;
  salt: string;
  hash: string;
  updatedAt: Date;
};

function hashPassword(password: string, salt: string) {
  return scryptSync(password, salt, 64).toString("hex");
}

function safeEqual(a: string, b: string) {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

export async function checkAdminLogin(
  db: Db,
  authHeader: string | undefined,
): Promise<boolean> {
  if (!authHeader?.startsWith("Basic ")) return false;

  const decoded = Buffer.from(authHeader.slice(6), "base64").toString("utf8");
  const colon = decoded.indexOf(":");
  if (colon < 0) return false;
  const username = decoded.slice(0, colon);
  const password = decoded.slice(colon + 1);

  const stored = await db
    .collection<AdminLoginDoc>(COLLECTION)
    .findOne({ _id: DOC_ID });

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
