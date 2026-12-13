#!/usr/bin/env node
/**
 * Prints a one-time link that signs a device in to /admin for 90 days.
 * The link works once, within 15 minutes.
 *
 * Usage:
 *   MONGO_CONNECTION_STRING=... node scripts/admin-sign-in-link.mjs [site-url]
 *
 * site-url defaults to https://soulector.app. Must hash exactly like
 * src/server/admin-login.ts.
 */
import { createHash, randomBytes } from "crypto";
import { MongoClient } from "mongodb";

const { MONGO_CONNECTION_STRING } = process.env;
if (!MONGO_CONNECTION_STRING) {
  console.error("Set MONGO_CONNECTION_STRING.");
  process.exit(1);
}
const site = (process.argv[2] ?? "https://soulector.app").replace(/\/$/, "");

const code = randomBytes(24).toString("base64url");
const now = new Date();

const client = new MongoClient(MONGO_CONNECTION_STRING);
try {
  await client.connect();
  const db = client.db("soulector");
  // Expired links and sessions clean themselves up.
  await db.collection("adminSignInLinks").createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
  await db.collection("adminSessions").createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 });
  await db.collection("adminSignInLinks").insertOne({
    _id: createHash("sha256").update(code).digest("hex"),
    createdAt: now,
    expiresAt: new Date(now.getTime() + 15 * 60 * 1000),
  });
  console.log(`${site}/api/admin/link?code=${code}`);
} finally {
  await client.close();
}
