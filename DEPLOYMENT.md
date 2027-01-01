# Deployment

How a Memoria release reaches the shared k3s cluster. Cluster files (the four
Deployments, the migration Job, secrets, ingress) live in the private `infra`
repository under `apps/memoria/`; its README, "How a release lands", is the
other half of this page. Hosting choices are in the owner's handbook
(`projects/memoria.md`).

## What runs

One image, four processes, plus a migration Job per release:

| Process   | Command                                  | Replicas            |
| --------- | ---------------------------------------- | ------------------- |
| web       | `node scripts/start-server.mjs`          | 1 (more when used)  |
| sync      | `node scripts/start-sync-server.mjs`     | 1 (see ARCHITECTURE) |
| worker    | `node scripts/start-outbox-worker.mjs`   | 1, `Recreate`       |
| scheduler | `node scripts/scheduler.mjs`             | 1, `Recreate`       |
| migrate   | `pnpm db:migrate` (Job, before the pods) | once per release    |

The worker and the scheduler have no HTTP endpoint. Give both a liveness probe
that runs `sh scripts/check-heartbeat.sh` (`periodSeconds: 30`,
`timeoutSeconds: 5`, `failureThreshold: 3`, `initialDelaySeconds: 30`), so a
hang restarts the container. They need a writable `/tmp`; see
[observability.md](docs/operations/observability.md#worker-and-scheduler-heartbeat).

The sync process requires only `DATABASE_URL`, `REDIS_URL`, `AUTH_URL` and
`AUTH_SECRET`. Do not hand it the storage, mail, AI, bootstrap or operations
secrets. It also reads `REDIS_KEY_PREFIX`, `TRUSTED_PROXY_CIDRS` and
`COLLABORATION_PROXY_SECRET`, which must match the web process.

## Settings that differ per environment

| Setting             | Staging              | Production                                  |
| ------------------- | -------------------- | ------------------------------------------- |
| `DEPLOYMENT_STAGE`  | `staging`            | unset (`production`)                        |
| `EMAIL_PROVIDER`    | optional             | required: `smtp`, `sendgrid` or `resend`    |
| `REGISTRATION_MODE` | `closed`             | `invite`; the owner issues invites          |
| `PASSKEYS_ENABLED`  | `false` until the final domain | `false` until the final domain   |
| `TRUSTED_PROXY_CIDRS` | the ingress CIDR   | the ingress CIDR                            |

The cluster must set `PASSKEYS_ENABLED=false` in both overlays. A passkey is
bound to the domain it was made on, so passkeys stay off until the app has its
final domain (handbook OWN-07). The setting defaults to `true` for self-hosters
on their own domain, so a missing setting turns passkeys on. With `false`,
every `/api/auth/passkey/*` endpoint answers 404 and the sign-in and Settings
pages offer no passkey.

Without a mail provider (staging), sharing a canvas shows the owner an
invitation link to copy. `node scripts/validate-env.mjs` (or starting the app) refuses
anything else that production needs.

## Database logins

The migration Job connects as the database owner (`memoria`). The web, sync,
worker and scheduler processes connect as `memoria_app`, which can read and
write rows but cannot create, change or drop tables. The cluster must create
`memoria_app` before the first release that carries the
`runtime_role_grants` migration; if it was created later, run
`pnpm db:grant-runtime-role` once as the owner. A setup without that role
(development, the small self-host set-up) keeps using one login.

## Release

1. Merge the change to `main` after `pnpm gate` passes (and the `build`,
   `integration`, `e2e` stages the change calls for, see AGENTS.md).
2. GitHub builds the release
   ([release-build.yml](.github/workflows/release-build.yml)): every gate
   stage but `perf`, `pnpm release` without `--push` (`pnpm audit`, image
   build, Trivy), and the browser tests on that image. A failure or a fixable
   high or critical finding stops it. Changes to documents alone build nothing.
3. When everything has passed it uploads the image to
   `ghcr.io/servesyourice/memoria` with two tags on one digest:
   `main-<commit time, UTC>-<commit>` and `checked-<commit>`. An uploaded
   image is never replaced. Nothing is signed.
4. If no build started, or one failed for a reason outside the code: on
   GitHub, Actions, "Release build", "Run workflow" on `main`.
5. In `infra`, the staging pin moves to the newest `main-` image: by itself
   once the image automation for memoria is switched on there, before that
   through a pull request to `apps/memoria/staging/release/kustomization.yaml`.
   The image carries its own commit (label and `SENTRY_RELEASE`), so the digest
   is all that changes.
6. Flux runs the migration Job, then rolls the Deployments
   (`maxUnavailable: 0`). A failed migration leaves the old release running.
7. Check staging: `pnpm smoke` with `AUTH_URL` set to the staging host and
   `OPERATIONS_BASE_URL=http://127.0.0.1:3000` through
   `kubectl -n memoria-staging port-forward deploy/memoria 3000` (the ingress
   hides `/api/ready` on purpose). Open a canvas in two browsers and edit.
8. Promote by copying the digest to
   `apps/memoria/production/release/kustomization.yaml`. That needs the
   `checked-<commit>` tag on the same digest.

Without GitHub: from a clean checkout of the commit run `pnpm release` (a dry
run) and, with the owner's go-ahead, `pnpm release --push`, which prints the
digest. It runs no tests, so run the gate first. The image is built for
`linux/amd64`, the server's platform, also on an Apple-silicon Mac. Such an
image has no `main-` tag, so its digest is pinned by a pull request, signed as
the README of `infra` says.

## Database changes: expand, then contract

During a rollout the old and new release run side by side, and the migration
has already run. So every migration must work with the release before it.
`pnpm check-migrations` (part of `pnpm gate`) enforces this.

Readiness checks the finished migrations bundled in the running image under
`prisma/migrations`. Keep that directory immutable and release-specific. An
unfinished or failed *newer* expand migration does not remove a compatible
older image from traffic; the newer image stays unready until all its required
migrations finish. Database and Valkey failures still remove traffic. Migration
Job success remains a separate rollout prerequisite; readiness is not permission
to bypass it. A release predating this readiness policy needs this fix deployed
before relying on this behavior.

- **Expand (any release):** add tables, nullable columns, columns with a
  default, indexes. The old release ignores them.
- **Contract (a later release):** drop or rename a column or table, change a
  type, make a column required. Do it only after a release that no longer
  reads or writes the old shape is live everywhere, and mark the migration
  with a line `-- contract: <which release stopped using it>`.
- **Renaming, step by step:** add the new column, write both, backfill
  (a job that is safe to run twice), read the new one, stop writing the old
  one; release; then drop the old column in a marked contract migration.

### When a migration fails halfway

The release that runs keeps serving and the new one stays out of traffic; no
person has to act for that. Prisma runs the statements of a migration one by
one, so the statements before the failure stay in the database. It then
refuses every later migration (P3009) until someone decides:

1. Read the error: the Job's log, or `logs` in `_prisma_migrations`.
2. Make the migration safe to run on what is there: `ADD COLUMN IF NOT EXISTS`,
   `CREATE TABLE IF NOT EXISTS`. It never finished anywhere, so this one may be
   edited. Release the image that carries the repaired file.
3. With the owner's login, run
   `pnpm exec prisma migrate resolve --rolled-back <migration name>`, then the
   migration Job again. The new release turns ready by itself.

A migration that must happen completely or not at all goes between `BEGIN;` and
`COMMIT;` (not possible with `CREATE INDEX CONCURRENTLY`). `pnpm drill
migration` rehearses all of this ([results](docs/operations/failure-drills.md)).

## Rollback

Revert the release commit in `infra`; Flux rolls back the pods. The schema is
not rolled back, which the expand/contract rule makes safe. A bad contract
migration may require a restore when it removed or rewrote data needed by the
older release; an expand migration that damaged data can require one too. Do
not roll back an incompatible image against that schema. Restore into isolation,
verify it, and follow the recovery runbook before switching traffic.

An older image also needs the settings it was started with. The sync process
of earlier releases refuses to start without its bootstrap, operations, model
key, mail and S3 settings, which this release no longer reads there. Remove
them from the sync process only when no rollback to such an image is planned.

## Restore

`docs/operations/backup-recovery.md` covers backups, the isolated restore
drill and incident recovery; `infra` `docs/recovery.md` covers the cluster's
database backups. Prove a restore before real data arrives.
