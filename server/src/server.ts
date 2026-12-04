// Standalone Vesh server (Bun).
//
// Serves the built client from `client/dist/`, dispatches
// `POST /api/actions` ({ action, args } -> { data } | { error })
// to the typed actions in `./actions`, serves uploaded wardrobe
// photos from `data/photos/` at `/photos/*`, and runs the Drizzle
// migrations (0001–0017) on startup.
//
// This process is also the privileged host: the secret-encryption
// handlers in `./privileged` run in-process (registered with the
// runtime below), with access to this process's environment —
// VESH_SETTINGS_KEY for AES-256-GCM encryption at rest (see
// render.yaml; without it, secrets are stored as plain text and
// Profile says so honestly).
//
//   bun run build   # client + server bundles
//   bun run start   # serves on $PORT (default 3000)
//
// Data lives in $VESH_DATA_DIR (default `<repo>/data`):
//   data/vesh.db   SQLite database (all accounts, wardrobes, sessions)
//   data/photos/       uploaded wardrobe photos, keyed per user
// No API keys are needed: every "AI" feature is computed
// deterministically from the user's own wardrobe rows.

import { join, resolve, extname } from "node:path";
import { stat } from "node:fs/promises";
import { Actions } from "./actions";
import { SecretHandlers } from "./privileged";
import { createRuntime, readBlobFile, type ActionDefinition } from "./runtime";

const rootDir = resolve(import.meta.dir, "../..");
const dataDir = process.env.VESH_DATA_DIR
  ? resolve(process.env.VESH_DATA_DIR)
  : join(rootDir, "data");
const clientDir = join(rootDir, "client", "dist");
const PORT = Number(process.env.PORT ?? 3000);
const HOST = process.env.HOST ?? "0.0.0.0";

const runtime = createRuntime({ rootDir, dataDir, privilegedHandlers: SecretHandlers });
const { blobs } = runtime;

const ACTIONS = Actions as unknown as Record<string, ActionDefinition>;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Turn a Zod validation failure into one readable line. */
function validationMessage(error: { issues?: readonly unknown[] }): string {
  const issues = error.issues ?? [];
  if (!issues.length) return "Invalid request.";
  return issues
    .map((raw) => {
      const issue = raw as { path?: unknown; message?: unknown };
      const path = Array.isArray(issue.path) ? issue.path.map(String).join(".") : "";
      const message = typeof issue.message === "string" ? issue.message : "invalid";
      return path ? `${path}: ${message}` : message;
    })
    .join("; ");
}

async function handleAction(req: Request): Promise<Response> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return json(400, { error: "Request body must be JSON." });
  }
  const action = (body as { action?: unknown })?.action;
  const args = (body as { args?: unknown })?.args ?? {};
  if (typeof action !== "string" || !action) {
    return json(400, { error: "Missing action name." });
  }
  const def = ACTIONS[action];
  if (!def) {
    return json(404, { error: `Unknown action: ${action}` });
  }
  const parsed = def.request.safeParse(args);
  if (!parsed.success) {
    return json(400, { error: validationMessage(parsed.error), issues: parsed.error.issues });
  }
  const ctx = runtime.createCtx();
  try {
    const result = await def.handler(ctx, parsed.data);
    const checked = def.response.safeParse(result);
    if (!checked.success) {
      console.error(`Action ${action} returned an invalid response:`, checked.error.issues);
      return json(500, { error: "The server returned an invalid response." });
    }
    return json(200, { data: checked.data });
  } catch (err) {
    const message = err instanceof Error && err.message ? err.message : "Something went wrong.";
    return json(400, { error: message });
  }
}

const STATIC_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".webp": "image/webp",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
};

async function serveFile(path: string, typeOverride?: string): Promise<Response | null> {
  let st;
  try {
    st = await stat(path);
  } catch {
    return null;
  }
  if (!st.isFile()) return null;
  const file = Bun.file(path);
  const headers: Record<string, string> = {};
  const type = typeOverride ?? STATIC_TYPES[extname(path).toLowerCase()];
  if (type) headers["content-type"] = type;
  return new Response(file, { status: 200, headers });
}

const server = Bun.serve({
  port: PORT,
  hostname: HOST,
  async fetch(req) {
    const url = new URL(req.url);
    const path = url.pathname;

    if (path === "/healthz") {
      return json(200, { ok: true, actions: Object.keys(ACTIONS).length });
    }

    if (path === "/api/actions") {
      if (req.method !== "POST") {
        return json(405, { error: "Use POST /api/actions with { action, args }." });
      }
      return handleAction(req);
    }

    if (req.method === "GET" && path.startsWith("/photos/")) {
      const key = decodeURIComponent(path.slice("/photos/".length));
      if (!key || key.split("/").includes("..")) return json(400, { error: "Invalid photo path." });
      const photo = await readBlobFile(blobs, key);
      if (!photo) return json(404, { error: "Photo not found." });
      return new Response(photo.bytes, {
        headers: {
          "content-type": photo.contentType,
          // Photo keys are unique per upload, so the bytes are immutable.
          "cache-control": "public, max-age=31536000, immutable",
        },
      });
    }

    if (req.method === "GET") {
      // Built client assets + SPA fallback (the app has no client routing;
      // every view is state, so unknown paths serve the same page).
      const clean = path === "/" ? "/index.html" : path;
      const target = join(clientDir, decodeURIComponent(clean));
      if (!target.startsWith(clientDir)) return json(400, { error: "Invalid path." });
      const file = await serveFile(target);
      if (file) return file;
      if (clean.startsWith("/assets/")) return json(404, { error: "Not found." });
      const index = await serveFile(join(clientDir, "index.html"));
      if (index) return index;
      return json(503, { error: "Client not built — run `bun run build` first." });
    }

    return json(404, { error: "Not found." });
  },
});

console.log(`Vesh standalone server listening on http://${server.hostname}:${server.port}`);
console.log(`Database: ${runtime.dbPath}`);
console.log(`Photos:   ${runtime.photosDir}`);
console.log(`Client:   ${clientDir} (${Object.keys(ACTIONS).length} actions)`);

const shutdown = () => {
  server.stop();
  runtime.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
