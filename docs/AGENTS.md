# Building this app (standalone)

This directory is the **standalone** copy of WearWise — it no longer runs
as a Muse web artifact. There is no `space.json` and no
`~/workspace/ts-spaces/<slug>/app.db` here. Do not follow the old
artifact instructions for this folder.

Build and run it with Bun:

```bash
bun install
bun run typecheck   # client + server, strict TypeScript
bun run build       # builds server/dist/server.js + client/dist/
bun run start       # runs migrations, serves on http://localhost:3000
```

- Client: `client/` (React 19). Server: `server/src/server.ts` (Bun HTTP
  server, `POST /api/actions`, photos at `/photos/*`) and
  `server/src/actions.ts` (typed actions). The Muse hosting SDK was
  replaced by the local runtime in `server/src/runtime.ts`
  (Drizzle + SQLite, disk-backed photo storage).

## This app's data

Data lives in `data/` (created on first start; git-ignored):
`data/wearwise.db` (SQLite, migrations in `drizzle/`) and
`data/photos/` (uploaded wardrobe photos). Override the location with
`WEARWISE_DATA_DIR`. Back up `data/` — it holds every account and photo.
