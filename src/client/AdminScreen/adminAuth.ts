/**
 * The admin screen signs in with a session cookie that the server sets and
 * the browser sends by itself (HttpOnly, so scripts on the page never see
 * it). It lasts 90 days on a device, or until signing out.
 *
 * Ways to get one: the password form here, or a one-time sign-in link made
 * with scripts/admin-sign-in-link.mjs.
 */

/** True when this device already has a working session. */
export async function checkSignedIn(): Promise<boolean> {
  const res = await fetch("/api/trpc/internal.testAuth");
  return res.ok;
}

export async function signIn(username: string, password: string) {
  const res = await fetch("/api/admin/session", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, password }),
  });
  return res.ok;
}

export async function signOut() {
  await fetch("/api/admin/session", { method: "DELETE" });
}
