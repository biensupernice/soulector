import { NextApiRequest, NextApiResponse } from "next";
import { createDbConnection } from "@/server/db";
import {
  redeemSignInLink,
  sessionCookie,
  startSession,
} from "@/server/admin-login";
import { isSecure } from "./session";

function page(res: NextApiResponse, status: number, body: string) {
  res
    .status(status)
    .setHeader("Content-Type", "text/html; charset=utf-8")
    .setHeader("Cache-Control", "no-store")
    .send(
      `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Soulector Admin</title>` +
        `<body style="font-family:system-ui,sans-serif;display:grid;place-items:center;min-height:90vh;margin:0;padding:24px;color:#111">` +
        `<div style="max-width:320px;width:100%;text-align:center">${body}</div></body>`,
    );
}

/**
 * A one-time sign-in link, made by scripts/admin-sign-in-link.mjs.
 *
 * Opening the link only shows a button; pressing it is what uses the link up.
 * Chat apps fetch links to build previews, and a link used up by a preview
 * would never work for the person it was sent to.
 */
export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse,
) {
  const code =
    req.method === "POST" ? req.body?.code : (req.query.code as string);

  if (typeof code !== "string" || !code) {
    return page(res, 400, "<p>This sign-in link is incomplete.</p>");
  }

  if (req.method === "GET") {
    return page(
      res,
      200,
      `<h1 style="font-size:20px">Soulector Admin</h1>` +
        `<form method="post"><input type="hidden" name="code" value="${encodeURIComponent(code)}">` +
        `<button style="width:100%;padding:14px;font-size:17px;border:0;border-radius:10px;background:#111;color:#fff">Sign in on this device</button></form>`,
    );
  }

  if (req.method !== "POST") {
    res.setHeader("Allow", "GET, POST");
    return res.status(405).end();
  }

  const db = await createDbConnection();
  if (!(await redeemSignInLink(db, decodeURIComponent(code)))) {
    return page(
      res,
      410,
      "<p>This sign-in link has expired or was already used. Ask for a new one.</p>",
    );
  }

  const token = await startSession(db);
  res.setHeader("Set-Cookie", sessionCookie(token, isSecure(req)));
  res.redirect(303, "/admin");
}
