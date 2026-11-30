#!/usr/bin/env node
/**
 * Sets the admin login (used by /admin and the internal tRPC procedures)
 * directly in the database. Once set, it replaces the
 * INTERNAL_AUTH_USERNAME / INTERNAL_AUTH_PASSWORD environment variables.
 *
 * Usage:
 *   MONGO_CONNECTION_STRING=... ADMIN_USERNAME=... ADMIN_PASSWORD=... \
 *     node scripts/set-admin-login.mjs
 *
 * Must hash exactly like src/server/admin-login.ts.
 */
import { randomBytes, scryptSync } from "crypto";
import { MongoClient } from "mongodb";

const { MONGO_CONNECTION_STRING, ADMIN_USERNAME, ADMIN_PASSWORD } = process.env;
if (!MONGO_CONNECTION_STRING || !ADMIN_USERNAME || !ADMIN_PASSWORD) {
  console.error(
    "Set MONGO_CONNECTION_STRING, ADMIN_USERNAME and ADMIN_PASSWORD.",
  );
  process.exit(1);
}

const salt = randomBytes(16).toString("hex");
const hash = scryptSync(ADMIN_PASSWORD, salt, 64).toString("hex");

const client = new MongoClient(MONGO_CONNECTION_STRING);
try {
  await client.connect();
  await client
    .db("soulector")
    .collection("adminLogin")
    .replaceOne(
      { _id: "admin" },
      { username: ADMIN_USERNAME, salt, hash, updatedAt: new Date() },
      { upsert: true },
    );
  console.log(`Admin login set for "${ADMIN_USERNAME}".`);
} finally {
  await client.close();
}
