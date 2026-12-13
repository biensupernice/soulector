import { NextApiRequest, NextApiResponse } from "next";
import { createDbConnection } from "@/server/db";
import {
  checkPassword,
  endSession,
  sessionCookie,
  startSession,
} from "@/server/admin-login";

export function isSecure(req: NextApiRequest) {
  return (
    req.headers["x-forwarded-proto"] === "https" ||
    process.env.NODE_ENV === "production"
  );
}

/**
 * POST signs in with the admin login and leaves a session cookie on this
 * device. DELETE signs out: the session is removed, not just forgotten.
 */
export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse,
) {
  const db = await createDbConnection();

  if (req.method === "POST") {
    const { username, password } = req.body ?? {};
    if (
      typeof username !== "string" ||
      typeof password !== "string" ||
      !(await checkPassword(db, username, password))
    ) {
      return res.status(401).json({ ok: false });
    }
    const token = await startSession(db);
    res.setHeader("Set-Cookie", sessionCookie(token, isSecure(req)));
    return res.status(200).json({ ok: true });
  }

  if (req.method === "DELETE") {
    await endSession(db, req.headers.cookie);
    res.setHeader("Set-Cookie", sessionCookie(null, isSecure(req)));
    return res.status(200).json({ ok: true });
  }

  res.setHeader("Allow", "POST, DELETE");
  return res.status(405).json({ error: "Method Not Allowed" });
}
