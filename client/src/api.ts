// Typed RPC client for the standalone server. Types come straight
// from `server/src/actions.ts` — no codegen.
//
// The client POSTs `{action, args}` to `/api/actions` and reads
// `{data}` back (or `{error}` on failure) — the same envelope the
// Muse-hosted client used against `./actions`, now served by our own
// Bun server in `server/src/server.ts`.
//
// `import type { Actions }` is type-only by design: the client bundle
// never pulls in any server runtime (bun:sqlite, file APIs, etc.).
// With `verbatimModuleSyntax: true`, dropping `type` is a compile error.

import type { Actions } from "../../server/src/actions";
import type * as z from "zod";

type ClientActionShape = {
  request: z.ZodType;
  response: z.ZodType;
};

export type ActionClient<A extends Record<string, ClientActionShape>> = {
  [K in keyof A]: (args: z.input<A[K]["request"]>) => Promise<z.output<A[K]["response"]>>;
};

/**
 * Request shape for an action on a typed action client, by name.
 *
 *     import { api } from "./api";
 *     type Filter = ApiRequest<typeof api, "listArticles">;
 */
export type ApiRequest<
  C extends Record<string, (args: never) => Promise<unknown>>,
  K extends keyof C,
> = Parameters<C[K]>[0];

/**
 * Response shape for an action on a typed action client, by name.
 *
 *     import { api } from "./api";
 *     type Article = ApiResponse<typeof api, "listArticles">["articles"][number];
 */
export type ApiResponse<
  C extends Record<string, (args: never) => Promise<unknown>>,
  K extends keyof C,
> = Awaited<ReturnType<C[K]>>;

function createFetchActionClient<A extends Record<string, ClientActionShape>>(
  endpoint = "/api/actions",
): ActionClient<A> {
  return new Proxy({} as ActionClient<A>, {
    get(_target, name) {
      // Symbol keys and promise-protocol property names (then/catch/finally)
      // must NOT resolve to a phantom action. If `then` returned a
      // function, any accidental `await client` would see a thenable and
      // fire a network POST to a non-existent action named "then".
      if (typeof name !== "string") return undefined;
      if (name === "then" || name === "catch" || name === "finally") return undefined;
      return async (args: unknown) => {
        const actionCallId =
          typeof crypto.randomUUID === "function"
            ? crypto.randomUUID()
            : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
        const response = await fetch(endpoint, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-request-id": actionCallId,
          },
          body: JSON.stringify({ action: name, args: args ?? {}, actionCallId }),
        });
        let body: { data?: unknown; error?: unknown } | null = null;
        try {
          body = (await response.json()) as { data?: unknown; error?: unknown };
        } catch {
          body = null;
        }
        const errorMessage = (err: unknown): string | null => {
          if (typeof err === "string" && err) return err;
          if (err && typeof err === "object" && typeof (err as { message?: unknown }).message === "string") {
            return (err as { message: string }).message;
          }
          return null;
        };
        if (!response.ok) {
          throw new Error(errorMessage(body?.error) ?? `action ${name} failed (${response.status})`);
        }
        if (body && typeof body === "object" && "error" in body && body.error) {
          throw new Error(errorMessage(body.error) ?? `action ${name} error`);
        }
        return body?.data;
      };
    },
  });
}

const rawApi = createFetchActionClient<typeof Actions>();

/* ------------------------------------------------------------------ */
/* Session token (production auth)                                     */
/*                                                                     */
/* The server issues a random session token at login / register /      */
/* demo login; only its SHA-256 hash is stored server-side. The raw    */
/* token lives here (module state + localStorage so a reload keeps     */
/* the session) and is attached to every action call automatically —   */
/* call sites keep passing `userId`, and the server rejects any call   */
/* whose session doesn't belong to that user. The auth actions         */
/* themselves are excluded: they receive or mint the token.            */
/* ------------------------------------------------------------------ */

const TOKEN_KEY = "ww-session";
const AUTH_ACTIONS = new Set(["login", "register", "demoLogin", "getSession", "requestPasswordReset", "resetPassword", "getGoogleAuthStatus", "startGoogleAuth", "googleSignIn", "verifyEmail", "resendVerificationCode", "getGrievanceContact", "requestUnlockCode", "redeemUnlockCode", "requestClaimCode"]);

let sessionToken: string | null = (() => {
  try { return window.localStorage.getItem(TOKEN_KEY); } catch { return null; }
})();

export function setSessionToken(token: string | null): void {
  sessionToken = token;
  try {
    if (token) window.localStorage.setItem(TOKEN_KEY, token);
    else window.localStorage.removeItem(TOKEN_KEY);
  } catch { /* storage may be blocked — the in-memory token still works for this session */ }
}

export function getSessionToken(): string | null {
  return sessionToken;
}

type AnyActionFn = (args: Record<string, unknown>) => Promise<unknown>;

export const api: typeof rawApi = new Proxy(rawApi, {
  get(target, prop, receiver) {
    const value = Reflect.get(target, prop, receiver) as unknown;
    if (typeof prop !== "string" || typeof value !== "function" || AUTH_ACTIONS.has(prop)) {
      return value;
    }
    const fn = value as AnyActionFn;
    return (args: Record<string, unknown> = {}) =>
      sessionToken ? fn({ ...args, sessionToken }) : fn(args);
  },
});
