# Implementation Kanban

Rules: one `DOING` (the owner may run independent cards in parallel); take
the first `READY`; user fills choices in `USER DECISIONS`.

Only rows below and their linked task files are current. Completed cards and
superseded plans live in Git history; gaps in card numbering are intentional.

`pnpm gate fast` (lint, type-check, 1512 unit tests with coverage, route
coverage) passes with Node 26.13.0, and the real-Valkey ACL suite (`pnpm gate
redis`) passes 7/7. On PostgreSQL 18.6 the migrations, drift check and
integration suite (86 tests) pass when run step by step. On 2026-11-07 the
owner ran `pnpm gate integration`, `pnpm gate e2e`, `pnpm gate container` and
`pnpm smoke` on Node 26 on the dev machine and reported no errors (pass counts
were not recorded); WebKit on Windows now retries once (PR #89).
A backup to SeaweedFS and the documented restore drill passed (RPO 134s, RTO
16s).

On 2026-11-21 an agent session ran the stages the 2026-11-14 batch skipped
(DEC-023) on Node 26.13.0: `pnpm gate fast` (3040 tests), `pnpm gate build`,
`pnpm gate redis` on Valkey 9.1.3 (12/12) and the integration suite on
PostgreSQL 18.6 (297/297, drift check clean; `prisma migrate deploy` on a new
empty database, because Prisma refuses `migrate reset` from an agent). It
fixed the four failures it found. `pnpm gate e2e` and the image build did not
run: under 5 GB of free disk and only Chromium.

## DOING

| Card | Outcome | Evidence |
| ---- | ------- | -------- |

## READY

IMP-154, IMP-156 and IMP-158 (WAITING) come from the handbook's 2026-11-21 re-check (`board.md`
CHK-ME-1 to CHK-ME-3).

| Card | Outcome | Depends |
| ---- | ------- | ------- |
| [IMP-159](tasks/IMP-159.md) | Make native canvas exports restorable | |
| [IMP-160](tasks/IMP-160.md) | Preserve manual saves and make version restores reversible | |
| [IMP-161](tasks/IMP-161.md) | Protect unsynced edits through sign-out and sync failures | |
| [IMP-162](tasks/IMP-162.md) | Keep automatic capture tied to a stable private Inbox | |
| [IMP-163](tasks/IMP-163.md) | Keep Ask prompts inside the chosen canvas or tag | |
| [IMP-164](tasks/IMP-164.md) | Make connected-app consent explicit and usable on phones | |
| [IMP-165](tasks/IMP-165.md) | Keep encrypted data readable during restore and key rotation | |
| [IMP-166](tasks/IMP-166.md) | Keep canvas tools reachable at tablet widths | |
| [IMP-167](tasks/IMP-167.md) | Include enabled polls in canvas reads and exports | |
| [IMP-168](tasks/IMP-168.md) | Require a deliberate email verification action | |
| [IMP-169](tasks/IMP-169.md) | Show who can see a canvas and its history | |
| [IMP-170](tasks/IMP-170.md) | Make automatic AI processing of saved links an explicit choice | |
| [IMP-171](tasks/IMP-171.md) | Keep a compatible release serving during a failed migration | |
| [IMP-172](tasks/IMP-172.md) | Make snapshot coverage visible on large canvases | |
| [IMP-173](tasks/IMP-173.md) | Bound export memory and preserve account data across large archives | |
| [IMP-174](tasks/IMP-174.md) | Keep urgent mail responsive during heavy background work | |
| [IMP-175](tasks/IMP-175.md) | Make semantic retrieval reliable beyond 2,000 embeddings | |
| [IMP-176](tasks/IMP-176.md) | Match signup and feature descriptions to deployment settings | |
| [IMP-177](tasks/IMP-177.md) | Bring recent canvases within reach on small screens | |
| [IMP-178](tasks/IMP-178.md) | Let people resume and download completed account exports | |
| [IMP-179](tasks/IMP-179.md) | Verify privacy boundaries for browser diagnostics | |

## WAITING

| Card | Outcome | Depends |
| ---- | ------- | ------- |
| [IMP-056](tasks/IMP-056.md) | Deploy Memoria on the k3s cluster (manifests merged in ServesYouRice/Infra#4; secrets and staging release open) | DEC-004 |
| [IMP-110](tasks/IMP-110.md) | Optional full copy of saved pages (built; needs a real-browser run) | DEC-020 |
| [IMP-119](tasks/IMP-119.md) | Settings page shows one copy of each field while it loads | DEC-022 |
| [IMP-140](tasks/IMP-140.md) | Press and hold opens an item's menu on touch screens (built; needs a real iPhone check) | DEC-021 |
| [IMP-115](tasks/IMP-115.md) | A hosted paid plan people can sign up and pay for | DEC-019 |
| [IMP-154](tasks/IMP-154.md) | Run the stages the 2026-11-14 batch skipped (build, integration, redis pass; `pnpm gate e2e` left) | DEC-023 | The 2026-11-14 batch was merged without its build, integration and browser stages (owner, 2026-11-14). An agent session ran build, integration and redis on 2026-11-21 and fixed what failed (IMP-154). Still to run on the dev machine: `pnpm gate e2e` on Chromium, Firefox and WebKit, and one image build (`pnpm release`, dry run) to read its size (IMP-156); the session had under 5 GB of free disk and no Firefox or WebKit | Run both on the dev machine; record the image size and the largest layers (`docker history`) | | IMP-154, IMP-156, IMP-110, IMP-140 |
| [IMP-156](tasks/IMP-156.md) | Measure the production image; under 1 GB | DEC-023 |
| [IMP-158](tasks/IMP-158.md) | Measure the outbox worker's memory with real PDFs on the shared server | IMP-056 |

## USER DECISIONS

Fill `Choice`; an executor then moves the related card from `WAITING` to
`READY` when all dependencies are satisfied.

| ID | Decision | Recommended | Choice | Unblocks |
| -- | -------- | ----------- | ------ | -------- |
| DEC-001 | May agents add `apps/memoria/` to the infra repo (a push to its `main` deploys)? | Yes, staging first, via PR | Yes (owner, 2026-11-02) | IMP-056 |
| DEC-003 | Give agent sessions push access to `ServesYouRice/infra` (session permission for adding the repo was denied) | Allow `add_repo` for infra in session settings | Yes (owner, 2026-11-06) | IMP-056 |
| DEC-004 | Fill the infra PR's secrets and `CHANGE_ME` values (hosts, R2, SMTP, SOPS), confirm registration modes, then release a staging image | Staging first; registration `closed` on staging, `invite` on production | | IMP-056 |
| DEC-005 | Run `pnpm gate integration`, `pnpm gate e2e`, `pnpm gate container` and `pnpm smoke` on Node 26 on the dev machine (agent sessions are blocked by Prisma's AI guard on `migrate reset` and by the sandbox proxy's TLS in the image build) | Run on the dev machine | Done, no errors reported (owner, 2026-11-07) | IMP-058, IMP-056 |
| DEC-016 | Which single word does the app use for a user's space: "canvas" or "board"? | "canvas" (already used on the dashboard and in most screens) | "canvas" (owner, 2026-11-11) | IMP-088 |
| DEC-017 | Which licence does Memoria publish under, and which features are promised to stay free? | AGPL-3.0 (used by comparable self-hosted tools); always free: self-hosting, passkeys and two-step codes, export, AI on your own key | AGPL-3.0; always free: self-hosting, passkeys and two-step codes, export, AI on your own key (owner, 2026-11-11) | IMP-112 |
| DEC-018 | May Memoria fetch video transcripts automatically? YouTube has no open official way to read captions of other people's videos; unofficial tools work but can break and sit in a grey area of its terms | No automatic fetching: ship time-stamped notes and pasted transcripts only | Yes, as an opt-in switch: off by default, switched on per deployment (owner, 2026-11-11) | IMP-114 |
| DEC-019 | Hosted paid plan: what does the paid plan add, what does it cost, and who takes the payments? | One paid plan next to a free one; it sells hosting, more storage and included AI, never the features promised free in DEC-017; a payment company that also handles sales tax | Not at launch; decide later (owner, 2026-11-14) | IMP-115 |
| DEC-020 | Run the page-capture worker once with a real browser: `COMPOSE_PROFILES=capture PAGE_CAPTURE=true docker compose up --build capture-worker`, save a link, and confirm a picture and PDF appear | Run on the dev machine | Owner runs it on the dev machine (owner, 2026-11-14) | IMP-110 |
| DEC-021 | On a real iPhone or iPad: hold a note ~0.5 s, the item menu opens at the finger with no text-selection bubble; drag, pinch, tap and double-tap still work; on Android the menu opens once | Check on a real device | Owner checks on a real iPhone (owner, 2026-11-14) | IMP-140 |
| DEC-022 | Duplicate Settings fields come from React re-rendering the `loading.tsx` boundary while the server copy is still hidden; the trigger is unknown. Either debug against a production build on the dev machine, or delete `src/app/settings/loading.tsx` (Settings loses its loading placeholder) | Debug on a production build first | Debug against a production build (owner, 2026-11-14) | IMP-119 |
| DEC-023 | Run `pnpm build`, `pnpm gate integration` and `pnpm gate e2e` on Node 26 on the dev machine for the 2026-11-14 batch (agent sessions had no disk for a build, no browser stack and no Redis) | Run on the dev machine | Merge without them (owner, 2026-11-14) | IMP-110, IMP-140 |
| DEC-024 | Production sign-up: how do new people get in? Today `REGISTRATION_MODE=invite` and nothing creates an invite (handbook INF-32) | Keep `invite`; build an owner-only invite command and Settings page | Invite-only with an owner invite page and command (owner, 2026-11-14) | IMP-153 |
| DEC-025 | May the optional page-capture worker (`Dockerfile.capture`: Chromium, an image of about 1 GB, a 1 GB memory limit, `PAGE_CAPTURE=true`) run on the shared server? (handbook CHK-ME-3) | Keep it off there until IMP-110's real-browser run has measured its memory and the server has room | | `PAGE_CAPTURE` in `infra` |
