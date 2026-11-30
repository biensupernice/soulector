import * as trpc from "@trpc/server";
import * as trpcNext from "@trpc/server/adapters/next";
import { checkAdminLogin } from "./admin-login";
import { createDbConnection } from "./db";

// eslint-disable-next-line @typescript-eslint/no-empty-interface
interface CreateContextOptions {
  // session: Session | null
  isAuthenticated?: boolean;
}

/**
 * Inner function for `createContext` where we create the context.
 * This is useful for testing when we don't want to mock Next.js' request/response
 */
export async function createContextInner(_opts: CreateContextOptions) {
  const db = await createDbConnection();
  return {
    db,
    isAuthenticated: _opts.isAuthenticated || false,
  };
}

export type Context = trpc.inferAsyncReturnType<typeof createContextInner>;

/**
 * Creates context for an incoming request
 * @link https://trpc.io/docs/context
 */
export async function createContext(
  opts: trpcNext.CreateNextContextOptions,
): Promise<Context> {
  // for API-response caching see https://trpc.io/docs/caching

  const db = await createDbConnection();
  const isAuthenticated = await checkAdminLogin(
    db,
    opts.req.headers.authorization,
  );

  return { db, isAuthenticated };
}
