# Memoria

Memoria is a stateful Node application for visual note organization. It combines a free-form canvas (notes, links, pictures, PDFs, drawings and polls) with versioned canvases, templates, canvas duplication, sharing, comments, real-time collaboration, and editing while offline. AI features and connected agents are optional, and AI can run on a person's own key. Off unless you switch them on: full copies of saved pages (`PAGE_CAPTURE`) and fetching video transcripts (`VIDEO_TRANSCRIPT_FETCH`).

## Production Model

- Runtime: stateful Node server with Next.js App Router and a custom WebSocket server
- Required production services: PostgreSQL, Redis, and upload storage (S3-compatible object storage, or a disk volume in the small set-up)
- Target platform: the owner's shared k3s cluster (PostgreSQL 18 via CloudNativePG, Valkey, Cloudflare R2); cluster configuration lives in the private `infra` repo
- Reference self-host stack: Docker Compose, with SeaweedFS serving the S3 API under the `minio` service name; this is for local and self-host use only
- One app, one version to upgrade: the web app, sync server, workers and scheduler all run from the same image, so upgrading means moving to one new version
- Non-goal for v1: serverless-first deployment

## Quick Start

### Development

```bash
pnpm setup:dev
pnpm dev
pnpm sync:dev   # in a second terminal: the collaborative document sync server
```

`pnpm dev` proxies `/api/collaboration/sync` to the sync server on port 3001
(`SYNC_SERVER_INTERNAL_URL`). Without it the canvas still works, but saves
through the HTTP API instead of editing live with collaborators.

What `pnpm setup:dev` does:

- prepares `.env` from `.env.example` without deleting existing state
- generates local secrets and a bootstrap token if missing
- starts PostgreSQL, Redis, and the S3-compatible object store (SeaweedFS under the `minio` service name)
- ensures the default object-storage bucket exists
- runs Prisma generate and development migrations
- optionally supports `--seed`

### Self-Host: pick a set-up

| | Small set-up | Full set-up |
| --- | --- | --- |
| Command | `pnpm setup:small` | `pnpm setup:selfhost` |
| Parts running | 6: app, sync, worker, scheduler, PostgreSQL, Redis | 10: the same, plus gateway, object storage, backup, backup monitor |
| Uploads | Disk volume (`uploads_data`) | S3-compatible object storage |
| Backups | You run them (database and the uploads volume) | Scheduled, encrypted, checked off-host |
| HTTPS | Your own proxy in front | Bundled Caddy gateway |
| More replicas | No | Yes (`replicas` profile) |
| Pick it when | One small server, a few people, you already have a reverse proxy | Several people rely on it, you want backups and room to grow |

Memory use at rest is in
[docs/operations/resource-budgets.md](docs/operations/resource-budgets.md).

#### Small set-up

```bash
MEMORIA_PUBLIC_URL=https://notes.example.com \
EMAIL_PROVIDER=smtp SMTP_HOST=... SMTP_PORT=587 SMTP_USER=... SMTP_PASS=... \
EMAIL_FROM=notes@example.com EMAIL_SENDER_VERIFIED=true \
EMAIL_DELIVERY_PROBE_TO=you@example.com \
pnpm setup:small
```

It writes `.env.small`, starts `docker-compose.small.yml`, and checks that
the app, the database, Redis, uploads and a live editing connection all work.
Point your own HTTPS proxy (Caddy, nginx, Traefik, a Cloudflare Tunnel) at
`127.0.0.1:3000`, and make sure it passes WebSocket connections for
`/api/collaboration/`. Use `http://localhost:3000` as the address to try it
on one machine first.

What you give up compared with the full set-up: no bundled object storage
(uploads sit in a Docker volume, so the app cannot run a second copy), no
scheduled backups (back up the database and the `uploads_data` volume
yourself), and no bundled HTTPS gateway.

#### Full set-up

```bash
pnpm setup:selfhost
```

What `pnpm setup:selfhost` does:

- prepares `.env.selfhost`
- generates secrets and a one-time bootstrap token
- builds and starts the full Docker Compose stack
- runs production migrations in the app container
- runs live smoke checks against the app HTTP and collaboration paths
- prints the bootstrap URL for first-run initialization

After the stack is up, open `/setup`. It first runs the set-up check (database,
Redis, uploads, sync server, and a live connection through your proxy) and
names the fix for anything that fails. Then create the first owner account. That flow creates:

- the first owner user
- the default `Personal` workspace
- the default `Inbox` canvas

## Operator Commands

- `pnpm setup:dev`
- `pnpm setup:selfhost`
- `pnpm setup:small`
- `pnpm doctor` (`pnpm doctor:small` for the small set-up)
- `pnpm smoke`
- `pnpm stack:up`
- `pnpm stack:down`
- `pnpm stack:logs`
- `pnpm build`
- `pnpm start`
- `pnpm invite <email> [--days 1-30] [--no-email]`
- `pnpm uploads:recompute-quota [<email or account id>] [--apply]`

With `REGISTRATION_MODE=invite`, new people need an invite. The owner (the
first account, made in `/setup`) makes one in Settings → Invites, or with
`pnpm invite`, which prints a single-use sign-up link (7 days by default). The
link is shown once; only its hash is stored. When a mail provider is set, the
outbox worker also emails it.

`pnpm uploads:recompute-quota` compares the upload space each account is charged
for with the files it really has, for one account or for all. It only reports;
add `--apply` to store the right totals. Uploads that a crash left unfinished
give their space back by themselves after a day.

`pnpm doctor` validates the current env file, database reachability, Redis reachability, object storage reachability, Prisma migration status, pgvector availability, and, when the app is reachable, the live HTTP/WebSocket smoke path, including a live editing connection opened through the public address (`AUTH_URL`). Each failure prints a `Fix:` line in plain words. `pnpm smoke` runs the live app checks directly.

## Agent Foundation

The first agent/control-plane slice is now in the repo. It includes:

- owner-managed `AgentProfile` APIs under `/api/v1/agent-profiles`
- BYOK `ModelCredential` storage under `/api/agent/v1/providers`
- `IntegrationAccount` token issuance and authenticated ingress under `/api/agent/v1/integrations`
- agent-scoped canvas, item, knowledge, and action routes under `/api/agent/v1/*`
- MCP-first external transport at `/api/agent/v1/mcp`
- audited agent comment writes, grouped item writes, bulk preview checkpoints, and approved suggestion execution
- signed outbound webhook execution for approved external actions
- audited `AgentAction`, `ChangeSet`, `ChangeRecord`, `Suggestion`, `KnowledgeEntity`, `KnowledgeRelation`, `ItemEntityLink`, `WorkspaceCheckpoint`, and `AgentJob` primitives
- a read-only organizer tab on each canvas backed by `CanvasView`
- a settings-side agent control center for suggestion review, execution, and change-set rollback
- OAuth 2.1 sign-in for remote MCP clients (Claude, ChatGPT, OpenClaw, Hermes) with per-app board scope; see [docs/agents/connect-ai-apps.md](./docs/agents/connect-ai-apps.md)
- "Sort into piles": the built-in organizer (or any connected agent) proposes titled frames for loose Inbox items, applied only after approval and undoable in one step
- an instruction-only agent skill in [integrations/skills/memoria](./integrations/skills/memoria/SKILL.md)

Current limits:

- scope is canvas-level only
- inbound automation uses authenticated `integrations/*`; the old generic webhook trigger route is disabled
- outbound webhooks are currently limited to approved external-action execution through `WEBHOOK` integration accounts
- the organizer remains a derived read-only lens; it does not silently mutate the manual canvas
- derived relations remain canvas-scoped and intentionally lightweight until broader cross-canvas semantics are proven

## Stack

- Next.js 16
- TypeScript
- Prisma + PostgreSQL
- Better Auth exact-pinned in `package.json` (with `@better-auth/passkey`): Argon2 credentials, passkeys, and authenticator-app two-factor on database sessions
- Redis + ioredis
- TanStack Query
- Konva / react-konva
- Yjs + Hocuspocus (collaborative sync server) + ws
- Zod
- Material UI

## Environment

Use `.env.example` as the source template. Important variables:

- `DATABASE_URL`
- `REDIS_URL`
- `REDIS_KEY_PREFIX` (default `memoria:`; every Redis key and pub/sub channel
  lives under it, so a shared Valkey can limit Memoria's ACL user to
  `~memoria:*` and `&memoria:*`)
- `AUTH_URL`
- `AUTH_SECRET`
- `APP_BOOTSTRAP_TOKEN`
- `MODEL_CREDENTIAL_ENCRYPTION_KEY`
- `UPLOAD_STORAGE`
- `UPLOAD_LOCAL_DIR` (small set-up: the folder for uploads on disk)
- `S3_BUCKET`
- `S3_REGION`
- `S3_ENDPOINT`
- `S3_ACCESS_KEY_ID`
- `S3_SECRET_ACCESS_KEY`
- `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `OIDC_BUTTON_LABEL`
  (optional: "Sign in with" an existing login system; see
  [docs/operations/single-sign-on.md](docs/operations/single-sign-on.md))

Production rules enforced by the app:

- Redis is required
- uploads use S3-compatible storage, or a named disk folder (`UPLOAD_STORAGE=local` with `UPLOAD_LOCAL_DIR`, small set-up only)
- a bootstrap token must exist for first-run setup
- production email uses `sendgrid`, `resend`, or `smtp` (`SMTP_*` settings, TLS required); the `console` provider is development/test only

## Development Notes

- `pnpm build` now validates environment configuration before running `next build`
- `pnpm build` also emits the compiled custom server bundle at `dist/server.mjs`
- `pnpm start` runs the compiled custom Node server in a cross-platform way
- the collaboration server depends on the same Node runtime path as the main app

## Project Areas

- `src/app`: routes, pages, API handlers
- `src/features`: feature-specific UI
- `src/lib`: auth, validation, collaboration, caching, hooks, infrastructure helpers
- `prisma`: schema, migrations, seed
- `scripts`: setup, diagnostics, stack control

## Project State

Use this README and [ARCHITECTURE.md](./ARCHITECTURE.md) as the maintained
project documentation. [implementation/KANBAN.md](./implementation/KANBAN.md)
is the only live implementation backlog; its linked cards contain executable
scope and acceptance criteria. Superseded plans, completed cards, and audits are
available from Git history rather than retained beside live work.

## Verification

Verification is local, before the push. After a merge to `main` the release
build runs the same gate on GitHub, without the `perf` stage, and uploads the
image ([DEPLOYMENT.md](./DEPLOYMENT.md#release)). `pnpm gate` is the single entry
point (`scripts/gate.mjs` also pins the Node and pnpm versions):

```bash
pnpm gate                # fast: install, prisma generate, lint, type-check, coverage, route coverage
pnpm gate build          # production build + bundle budgets
pnpm gate audit          # prod dependency audit, license inventory, GPL/AGPL denial
pnpm gate integration    # PostgreSQL integration + schema drift (TEST_DATABASE_URL, a *test* DB; a Redis at TEST_REDIS_URL)
pnpm gate redis          # real Valkey under the shared-cluster ACL (~memoria:*, &memoria:*) (docker)
pnpm gate container      # clean image build + CycloneDX SBOM (docker, syft)
pnpm gate e2e            # production-image E2E + ops smoke: chromium, firefox, webkit (docker)
pnpm gate perf           # canvas speed with 2,000 items: chromium (docker); by hand, see below
pnpm gate all            # every stage above
pnpm gate --list         # stage descriptions
```

`perf` is the one stage nothing runs by itself, because it measures the machine
as much as the code. Run it before merging a change to the canvas; the pre-push
hook names such pushes
([why, and when](./docs/operations/resource-budgets.md#when-it-runs)).

`pnpm drill` breaks the production image on purpose: a migration that fails
halfway, a very large export, a lost cache
([when, and the last results](./docs/operations/failure-drills.md)).

Set `GATE_STRICT_RUNTIME=1` to fail (instead of warn) when the local Node or
pnpm differs from the pinned versions. Run `pnpm doctor` for environment checks.

## Licence

Memoria is free software under the GNU Affero General Public License v3.0
(`AGPL-3.0-only`, full text in [`LICENSE`](LICENSE)). In plain words: you
may use, change and share it, and run it for others, as long as you share
your changes under the same terms with the people who use your copy.

These features will always stay free and never be put behind a payment:

- Running Memoria on your own server
- Passkeys and two-step codes
- Exporting everything you made
- AI on your own key
