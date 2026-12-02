// Standalone runtime — the local replacement for `@hatch/space-sdk`.
// The Vesh actions were written against the SDK's portable contract:
//   - `defineAction({ request, response, handler })`
//   - `ctx.db<T>()` returning a Drizzle DB
//   - `ctx.blobs.{put, getUrl, delete, head, list}`
//   - `ctx.invalidateQueries()` (a cross-client signal; a no-op here —
//     the client already refetches through React Query on mutation success)
// This file provides exactly that contract on top of Bun + SQLite +
// disk-backed photo storage, with no Muse runtime involved.
//
// Nothing here is Vesh-specific: it is the seam a future host
// (or a different database/blob backend) would replace.

import { mkdirSync } from "node:fs";
import { mkdir, readFile, readdir, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, extname, join, resolve, sep } from "node:path";
import { Database } from "bun:sqlite";
import { drizzle, type BunSQLiteDatabase } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import { z } from "zod";

export { z };

/* ------------------------------------------------------------------ */
/* Action definitions (same shape as the SDK's defineAction)           */
/* ------------------------------------------------------------------ */

export const ACTION_BRAND = "@hatch/space-sdk/action/v1" as const;

export interface ActionDefinition<
  Req extends z.ZodType = z.ZodType,
  Res extends z.ZodType = z.ZodType,
> {
  readonly __brand: typeof ACTION_BRAND;
  readonly request: Req;
  readonly response: Res;
  readonly description?: string;
  readonly handler: (ctx: Ctx, args: z.infer<Req>) => Promise<z.infer<Res>>;
}

export function defineAction<
  Req extends z.ZodType,
  Res extends z.ZodType,
>(spec: {
  request: Req;
  response: Res;
  description?: string;
  handler: (ctx: Ctx, args: z.infer<Req>) => Promise<z.infer<Res>>;
}): ActionDefinition<Req, Res> {
  return {
    __brand: ACTION_BRAND,
    request: spec.request,
    response: spec.response,
    description: spec.description,
    handler: spec.handler,
  };
}

/** The shape `server/src/actions.ts` must satisfy (same as the SDK's). */
export type ActionsModule = Record<
  string,
  Omit<ActionDefinition, "handler"> & {
    handler: (ctx: Ctx, args: any) => Promise<any>;
  }
>;

/* ------------------------------------------------------------------ */
/* Database                                                            */
/* ------------------------------------------------------------------ */

/** The portable Drizzle surface the actions use. */
export type SpaceDb<TSchema extends Record<string, unknown> = Record<string, never>> = Pick<
  BunSQLiteDatabase<TSchema>,
  "select" | "insert" | "update" | "delete" | "run" | "all" | "get"
>;

/* ------------------------------------------------------------------ */
/* Blob storage (disk-backed, replacing the space blob store)          */
/* ------------------------------------------------------------------ */

export type BlobPutData = string | ArrayBuffer | ArrayBufferView | Blob;

export interface BlobPutOptions {
  readonly contentType?: string;
}

export interface BlobUrlOptions {
  readonly expiresInSeconds?: number;
}

export interface BlobMetadata {
  readonly key: string;
  readonly contentType: string;
  readonly size: number;
  readonly sizeBytes: number;
  readonly etag: string;
  readonly visibility: "private" | "public";
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly public: boolean;
}

export interface BlobClient {
  put(key: string, data: BlobPutData, options?: BlobPutOptions): Promise<void>;
  getUrl(key: string, options?: BlobUrlOptions): Promise<string>;
  delete(key: string): Promise<void>;
  head(key: string): Promise<BlobMetadata | null>;
  list(prefix?: string): Promise<BlobMetadata[]>;
}

const CONTENT_TYPES: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

/**
 * Disk-backed blob store. Keys are stored as relative paths under
 * `baseDir` (e.g. `wardrobe-photos/u12/abc123.jpg`).
 *
 * `getUrl` returns a same-origin path (`/photos/<key>`). The key
 * contains 96 bits of randomness, so the URL is an unguessable bearer
 * URL — the same security model as the space blob store's signed URLs.
 * The URL is only ever handed out inside a session-gated action, so a
 * photo only reaches the account that uploaded it.
 */
export class DiskBlobClient implements BlobClient {
  readonly baseDir: string;
  readonly publicBase: string;

  constructor(baseDir: string, publicBase = "/photos") {
    this.baseDir = baseDir;
    this.publicBase = publicBase;
  }

  /** Resolve a key to a file path, rejecting escapes outside the base dir. */
  filePath(key: string): string {
    if (!key || key.startsWith("/") || key.split("/").includes("..")) {
      throw new Error(`Invalid blob key: ${key}`);
    }
    const path = resolve(this.baseDir, key);
    if (path !== this.baseDir && !path.startsWith(this.baseDir + sep)) {
      throw new Error(`Invalid blob key: ${key}`);
    }
    return path;
  }

  private async toBytes(data: BlobPutData): Promise<Uint8Array> {
    if (typeof data === "string") return new TextEncoder().encode(data);
    if (data instanceof Blob) return new Uint8Array(await data.arrayBuffer());
    if (data instanceof ArrayBuffer) return new Uint8Array(data);
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }

  async put(key: string, data: BlobPutData, _options?: BlobPutOptions): Promise<void> {
    const path = this.filePath(key);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, await this.toBytes(data));
  }

  async getUrl(key: string, _options?: BlobUrlOptions): Promise<string> {
    return `${this.publicBase}/${key.split("/").map(encodeURIComponent).join("/")}`;
  }

  async delete(key: string): Promise<void> {
    try {
      await unlink(this.filePath(key));
    } catch {
      /* already gone — nothing to clean up */
    }
  }

  async head(key: string): Promise<BlobMetadata | null> {
    let st;
    try {
      st = await stat(this.filePath(key));
    } catch {
      return null;
    }
    if (!st.isFile()) return null;
    return {
      key,
      contentType: CONTENT_TYPES[extname(key).toLowerCase()] ?? "application/octet-stream",
      size: st.size,
      sizeBytes: st.size,
      etag: `${st.size}-${st.mtimeMs}`,
      visibility: "private",
      createdAtMs: st.birthtimeMs,
      updatedAtMs: st.mtimeMs,
      public: false,
    };
  }

  async list(prefix = ""): Promise<BlobMetadata[]> {
    const out: BlobMetadata[] = [];
    const walk = async (dir: string, rel: string): Promise<void> => {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const childRel = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) await walk(join(dir, entry.name), childRel);
        else if (entry.isFile() && childRel.startsWith(prefix)) {
          const meta = await this.head(childRel);
          if (meta) out.push(meta);
        }
      }
    };
    await walk(this.baseDir, "");
    return out;
  }
}

/* ------------------------------------------------------------------ */
/* Per-invocation context                                              */
/* ------------------------------------------------------------------ */

export interface Ctx {
  readonly slug: string;
  readonly invocationId: string;
  readonly spaceDir: string;
  readonly db: <TSchema extends Record<string, unknown> = Record<string, never>>() => SpaceDb<TSchema>;
  readonly blobs: BlobClient;
  /** Cross-client refetch signal; a no-op standalone (the client refetches itself). */
  invalidateQueries(_invalidation?: unknown): void;
  /** Agent task spawner (Muse-hosted builds only). A standalone
      deployment has no agent, so this is absent and actions that
      need one — today only the password-reset email in
      `requestPasswordReset` — degrade honestly (delivery recorded
      as "no-email-channel") instead of crashing. */
  readonly agent?: {
    spawnTask(prompt: string): Promise<{ ok?: boolean } | null>;
  };
}

/* ------------------------------------------------------------------ */
/* Runtime: database + blobs + migrations                              */
/* ------------------------------------------------------------------ */

export interface Runtime {
  readonly rootDir: string;
  readonly dataDir: string;
  readonly dbPath: string;
  readonly photosDir: string;
  readonly db: BunSQLiteDatabase<Record<string, never>>;
  readonly blobs: DiskBlobClient;
  createCtx(): Ctx;
  close(): void;
}

/**
 * Open (creating if needed) the SQLite database at
 * `<dataDir>/vesh.db` and run the Drizzle migrations in
 * `<rootDir>/drizzle` (0001–0014). Photo bytes live in
 * `<dataDir>/photos/`, keyed exactly as before.
 */
export function createRuntime(options: {
  rootDir: string;
  dataDir?: string;
}): Runtime {
  const rootDir = resolve(options.rootDir);
  const dataDir = options.dataDir ? resolve(options.dataDir) : join(rootDir, "data");
  const photosDir = join(dataDir, "photos");
  mkdirSync(photosDir, { recursive: true });
  const dbPath = join(dataDir, "vesh.db");

  const sqlite = new Database(dbPath);
  const db = drizzle(sqlite);
  migrate(db, { migrationsFolder: join(rootDir, "drizzle") });

  const blobs = new DiskBlobClient(photosDir);

  return {
    rootDir,
    dataDir,
    dbPath,
    photosDir,
    db,
    blobs,
    createCtx(): Ctx {
      return {
        slug: "vesh",
        invocationId: crypto.randomUUID(),
        spaceDir: rootDir,
        db: <TSchema extends Record<string, unknown> = Record<string, never>>() =>
          db as unknown as SpaceDb<TSchema>,
        blobs,
        invalidateQueries(): void {
          /* no-op standalone */
        },
      };
    },
    close(): void {
      sqlite.close();
    },
  };
}

/** Read a blob's bytes back (used by the photo route in server.ts). */
export async function readBlobFile(blobs: DiskBlobClient, key: string): Promise<{ bytes: Buffer; contentType: string } | null> {
  const meta = await blobs.head(key);
  if (!meta) return null;
  const bytes = await readFile(blobs.filePath(key));
  return { bytes, contentType: meta.contentType };
}
