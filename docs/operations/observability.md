# Observability

The outbox worker reserves one admission slot for password resets, verification
and registration invites. Other jobs keep their own FIFO capacity; bulk mail
uses that background capacity too. A mixed worker uses at least two total slots
even when `OUTBOX_CONCURRENCY=1`; the default four slots allow three background
jobs and one urgent mail job. Reserved capacity is not borrowed by heavy jobs.
Every 30 seconds its structured `Outbox queue age by class` log reports
`queueAgeSeconds.urgentMail`, `queueAgeSeconds.background` and process memory.
Queue age measures time since the earliest pending `nextRunAt`, with delayed
retries clamped to zero. Compare these logs with mail-sink start timestamps in
the mixed-load drill; a reserved slot cannot bound provider latency or CPU stalls.

Launch-scale byte, item, timing, memory, export, and collaboration ceilings
are recorded in [resource-budgets.md](resource-budgets.md). Treat a budget
violation as a capacity incident; do not raise a limit before capturing a
fresh normal and hostile-flow trace.

Start the reference profile with:

```bash
docker compose --env-file .env.selfhost --profile observability up -d
```

Prometheus scrapes the protected application metrics endpoint with the
operations token mounted as a Compose secret. Grafana is available only on the
configured loopback port (3001 by default), and Alertmanager is on loopback
port 9093. The checked-in Alertmanager receiver retains and groups alerts in its
UI without embedding organization credentials; configure an external paging
receiver before relying on unattended notifications.

## Errors, traces and metrics export

All of these are read when a process starts or a page is served, never at
build time, so one image serves staging and production with different
settings. Each is off unless its variable is set.

| Variable | Process | Effect |
| --- | --- | --- |
| `SENTRY_DSN` | app, sync, workers | Server errors go to Sentry (production only). |
| `SENTRY_BROWSER_DSN` | app | Browser errors go to Sentry. |
| `SENTRY_ENVIRONMENT`, `SENTRY_RELEASE` | all | Tag Sentry events and the OTel resource. |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | app, sync, workers | Traces and metrics over OTLP/HTTP. |

**Browser Sentry.** The root layout reads `SENTRY_BROWSER_DSN` on each request
and renders it (with the environment and release) as
`<meta name="memoria-sentry-*">` tags. `src/instrumentation-client.ts` reads
the tags and only then loads the Sentry chunk, so a page served without a DSN
fetches no Sentry code (IMP-116). The CSP `connect-src` names the DSN's ingest
origin from the same variable at request time. `SENTRY_DSN` alone never turns
browser reporting on; set both, to the same DSN if one project is enough.
There is no `NEXT_PUBLIC_SENTRY_DSN` build argument any more.

**What a Sentry report may hold.** The browser, server and edge
configurations share `src/lib/telemetry/diagnostic-scrub.ts`. The SDK collects
no cookies, bodies, query strings, user addresses or local variables, and every
string in a report loses address queries, fragments, link tokens and element
labels. In the browser this runs around the transport, so it also holds for
traces and session replay, which `beforeSend` never sees. Replay is therefore
sent uncompressed.

Checked on 2026-12-31 with SDK 11.29.0 by
`tests/unit/browser-sentry-sent.test.ts`, part of `pnpm gate fast`: it runs the
SDK's browser build against a local collector through a password reset, a
shared page, a file preview and a note edit, and reads every byte sent.

| Setting | Sent | Never sent |
| --- | --- | --- |
| Errors (`SENTRY_BROWSER_DSN`) | error type, message and stack, page path, clicked element (tag, id, class), request paths, release, browser name, time zone; for one page load in ten a trace with the same paths | reset, share and embed tokens, search words, file signatures and names, note text and titles (see the limit below), passwords, console lines, IP address |
| Also replay (`SENTRY_BROWSER_REPLAY=true`) | page structure, clicks, scrolling; text and inputs as `*` of the same length; no pictures, video or embeds | the same |

One limit: an error message loses quoted text with a space in it, but keeps
single quoted words, because they are nearly always names from the code. A
one-word title, or text a message repeats without quotes, would be sent. The
test's page is a simulated one (happy-dom), so
web vitals and long-task reports are not exercised by it; they pass the same
transport.

**OpenTelemetry.** With `OTEL_EXPORTER_OTLP_ENDPOINT` set (for example
`http://otel-collector:4318`), each process exports traces and metrics to
`<endpoint>/v1/traces` and `<endpoint>/v1/metrics`:

- `memoria-web` (Next's `instrumentation.ts`): Next.js's own request, render
  and fetch spans.
- `memoria-sync` (`scripts/sync-server.ts`): `sync.authorize`,
  `sync.load_document` and `sync.apply_update` spans.
- `memoria-worker` (`scripts/outbox-worker.ts`) and `memoria-capture`: one
  `outbox.job` span per job, tagged with the job type.
- Metrics: every operational counter (the ones `/api/metrics` exposes to
  Prometheus) is also a `memoria.<name>` OTel counter, exported each minute.

The standard variables apply: `OTEL_SERVICE_NAME` and
`OTEL_RESOURCE_ATTRIBUTES` override the resource, `OTEL_EXPORTER_OTLP_HEADERS`
adds auth headers, per-signal `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` /
`..._METRICS_ENDPOINT` override the paths, and `OTEL_TRACES_SAMPLER_ARG`
(0 to 1, default 1) sets the parent-based sampling ratio. Span attributes
carry kinds and sizes, never canvas, user or job ids. When both Sentry and
OTLP are on, OTel owns the tracer provider (`enableOpenTelemetrySetup` is off
in `sentry.server.config.ts`); Sentry still reports errors. Buffered spans
and metrics are flushed on graceful shutdown (waiting at most five seconds);
an unreachable collector never blocks start-up or shutdown.

## Alert rules

Every rule in `monitoring/alerts.yml` has an explicit threshold, severity,
owner, and runbook. Exercise changes with:

```bash
docker run --rm -v "$PWD/monitoring:/work" \
  prom/prometheus:v3.5.0 \
  promtool test rules /work/alert-tests.yml
```

## Target down

Owner: platform. Confirm the app container is running, inspect its last stop
signal, and use public `/api/health` only to distinguish process liveness from
dependency readiness. Do not route traffic until authenticated `/api/ready`
recovers.

## Readiness

Owner: platform. Inspect the protected readiness checks. Database, migration,
and Redis failures remove traffic; private object-storage failure degrades the
upload feature and remains visible separately.

## Database

Owner: data. Check PostgreSQL health, connections, disk, and migration state.
Keep the app out of traffic until both database checks pass.

## Storage

Owner: storage. Verify the private source bucket, endpoint, credentials, and
representative authorized object reads. Existing note reads can continue while
uploads are degraded.

## HTTP errors

Owner: application. The critical threshold is more than five 5xx responses in
five minutes; the client-error warning is more than 100 4xx responses in ten
minutes. Correlate with deploys and structured request logs.

## Redis safety

Owners: platform and security. Redis unavailability removes the reference app
from traffic. Any recorded login/rate-limit safety failure pages security;
verify fail-closed behavior before restoring traffic.

## WebSockets

Owner: collaboration. Investigate more than 20 rejected upgrades in five
minutes or more than 4,500 concurrent connections (90% of the supported
single-instance ceiling). Check origins, authorization, Redis, and abusive
clients before raising limits.

## Outbox

Owner: delivery. A runnable job older than five minutes warns; any dead letter
or repeated claim failure is critical. Provider timeouts and lease loss warn
immediately. Inspect the protected outbox control, resolve the underlying
provider/dependency issue, then replay only safe dead jobs.

`MemoriaFileDeletionFailing` fires when deleting a stored file (an upload, a
canvas preview or an account export) has failed eight times, after about two
minutes, or has failed once and is more than two minutes overdue because many
others wait for the same slot. The deletion goes on by itself for two days, at most an hour apart, so
once storage answers again there is nothing to replay and the alert clears
within an hour. A worker runs one such deletion at a time.
Only after two days does the job become a dead letter. It then names a file
that is still in storage, perhaps of a deleted account: replay it, do not
ignore it.

## Worker and scheduler heartbeat

Owner: platform. The outbox worker, the capture worker and the scheduler
answer no HTTP requests. While they make progress they touch a file at least
every 30 seconds: `HEARTBEAT_FILE`, by default `/tmp/memoria-heartbeat`.
`sh scripts/check-heartbeat.sh [seconds]` exits with 1 when that file is
missing or older than the limit (120 seconds by default).

- The file goes stale when the event loop is blocked, a claim on the queue
  never returns, or a job still holds its slot a minute after its deadline.
- It stays fresh while the database or the app refuses calls: a restart does
  not fix those, and the outbox and readiness alerts cover them.

The check needs a writable `/tmp`. Compose marks a stuck container
`unhealthy` but does not restart it: run `docker compose restart <service>`.
On Kubernetes use the check as an `exec` liveness probe (`DEPLOYMENT.md`),
which restarts the container.

The scheduler writes its errors as one JSON object per line, with the same
`level`, `time`, `module` and `msg` fields as the other processes.

## Email

Owner: delivery. Check the provider status and verified sender/domain, then run
the controlled operations delivery probe. Preserve its job ID and mailbox
receipt as evidence. Recovery links use stable delivery IDs and remain valid if
a provider performs an at-least-once retry.

## AI budget

Owner: AI operations. Direct provider requests reserve worst-case tokens and
cost atomically in Redis before execution. `AI_ENABLED=false` is the operator
kill switch; `AI_DAILY_TOKEN_BUDGET`, `AI_DAILY_COST_MICRO_USD`, and
`AI_MAX_CONCURRENT_PER_USER` bound each account. Models that think before every
answer and cannot be told not to reserve 4,096 more output tokens per request;
without room for them the request is refused and not charged. Any budget rejection warns and
is visible in account settings. The separate agent-action gauge warns at 80% of
`AI_ACTION_BUDGET_DAILY` and becomes critical above 100%. Investigate runaway
automation or unexpected reservations before raising either budget.

Backup alerts and recovery actions are documented in
`docs/operations/backup-recovery.md`.
