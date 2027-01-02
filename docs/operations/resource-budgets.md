# Resource budgets

Memoria's launch profile keeps large canvases interactive by separating the
small whole-canvas index from viewport-sized item payloads. These are enforced
ceilings, not hints; a corrupted canvas or archive is rejected rather than
silently truncated.

| Surface | Launch budget | Enforcement/evidence |
| --- | ---: | --- |
| Canvas items | 2,000 items; regression sizes 500, 1,000, and 2,000 | capacity transaction lock and geometry/index route |
| Geometry index | 512 KiB serialized JSON | `/api/v1/canvas-items/geometry` returns 413 above the budget |
| Viewport response | 512 KiB serialized JSON | bounded response helper emits an authoritative cursor |
| Viewport page | 250 detailed items | 512-pixel tile quantization and cursor pagination |
| Accessible organizer | 50 detailed items per page | cursor-paginated infinite query and explicit item count |
| Pan/frame target | 16.67 ms per frame aim; 95% of frames within 50 ms (pan, drag) or 67 ms (zoom) at 2,000 items | padded, tile-stable viewport calculation avoids per-pointer requests; `pnpm gate perf` (see [Canvas speed](#canvas-speed-imp-103)) |
| Event-loop target | 50 ms maximum lag | verify with the browser Performance panel during the scale regression |
| Heap target | 64 MiB growth during a scale regression | compare a clean tab with each advertised item count |
| Collaboration regression | 50 concurrent clients | transport/admission tests exercise the bounded message path |
| Account export | 384 MiB uncompressed input, 256 MiB compressed archive | streaming meter fails closed; output is private and checksummed; see [account-exports.md](account-exports.md) |
| Export retention | 24 hours | durable delete job removes the private object |
| Saved page text | 256 KiB per link, 64 MiB per account (UTF-8) | `storePageCopy` cuts a page at the link budget and keeps no text once the account budget is full; `RESOURCE_BUDGETS.pageCopy` |
| Page picture and PDF (optional) | 3 MiB picture, 8 MiB PDF, 40 MiB download, 250 requests, 75 s per capture; at most half of the account's upload quota | the capture browser reaches the network only through a proxy that refuses internal addresses; `RESOURCE_BUDGETS.pageCapture`; see [page-capture.md](page-capture.md) |
| PDF file | 20 MiB per file, counted in the upload allowance (500 files, 100 MiB per account) | the upload route caps the request body before reading it and refuses larger files with 413; `RESOURCE_BUDGETS.pdf.maxFileBytes` |
| Pictures nothing shows any more | released after 30 days, by the daily `retention.trash` run | a picture counts as shown while any card (also in Trash or on a template), saved version, checkpoint, undoable change or waiting job names it; each saved version is read for this once and remembers its uploads (`uploadIds`), and a run that is out of time goes on in the next one |
| PDF text reading | files up to 10 MiB and 300 pages; 30 s and a 256 MiB heap per file; one file at a time per worker; up to 1 MiB of text per file, inside the 64 MiB saved-text budget | `readPdfText` runs pdf.js in a worker thread that is stopped at the time limit; larger or longer files are stored but say they were not read; `RESOURCE_BUDGETS.pdf` |
| Video transcripts and notes | 256 KiB per video and 64 MiB per account (UTF-8); 500 notes of 2,000 characters per video | a pasted transcript over the video budget is refused, a fetched one is cut to it, and none is kept once the account budget is full; `RESOURCE_BUDGETS.videoTranscript` |

The deterministic regression suite is `tests/unit/resource-budgets.test.ts`.
It serializes representative geometry at every advertised canvas size, checks
viewport stability, and admits the 50-client collaboration profile. Browser
timing and heap measurements are deliberately recorded in a real browser
profile rather than asserted against a noisy Node test runner; a release is
not considered scale-verified until those traces stay under the frame,
event-loop, and heap targets above.

Saved page text (IMP-094) is kept for every saved link while the person
keeps link reading on. At the launch scale (200 canvases of 2,000 items) an
account could otherwise hold gigabytes of web text, so the account budget
caps it at 64 MiB; that also keeps it well inside the account export's input
budget. Links saved after the budget is full keep their title and summary
but no page text.

PDF cards (IMP-113) keep their text in the same store and budget. A PDF is
stored when it is at most 20 MiB; its text is read by the `pdf.read` outbox
job only when the file is at most 10 MiB and 300 pages, and the read stops
after 30 seconds. pdf.js runs in a worker thread with a 256 MiB heap cap,
with script evaluation and font loading off, and a worker process reads one
PDF at a time (others wait their turn), so a hostile file costs at most one
thread for 30 seconds. A file over a reading limit, with no readable text
(scanned pages are not read), or over the saved-text budget is still kept,
and its card says why its words are not searchable.

AI has separate per-user token, cost, prompt-byte, and concurrency ceilings.
Those limits are configured with the `AI_*` environment variables and exposed
through the usage endpoint and settings page. See
`docs/operations/observability.md#ai-budget` for the operator response.

## Canvas speed (IMP-103)

`pnpm gate perf` (or `pnpm test:perf`) builds the image, starts the e2e
stack and runs `tests/perf/canvas-speed.perf.ts` in Chromium at 1440×900. It
imports a full canvas of 2,000 items (1,500 notes, 300 links, 100 groups,
100 arrows), opens it, waits for the live document to settle, then pans
with Space-drag, zooms with 30 wheel steps and drags a note. Frame time is
the gap between animation frames while the action runs; a "long frame" is
over 50 ms. The test fails when a budget is missed. Budgets live in
`tests/perf/budgets.ts`; change both places together.

| Measure | Budget | Run 1 | Run 2 | Run 3 |
| --- | ---: | ---: | ---: | ---: |
| Open (navigation to first notes drawn) | 6,000 ms | 1,521 ms | 1,406 ms | 1,707 ms |
| Pan, 95th percentile frame | 50 ms | 33.4 ms | 33.3 ms | 33.3 ms |
| Pan, long frames | 10% | 1.4% | 1.4% | 0.7% |
| Zoom, 95th percentile frame | 67 ms | 50 ms | 50 ms | 50 ms |
| Zoom, long frames | 10% | 5.0% | 0.9% | 2.8% |
| Drag a note, 95th percentile frame | 50 ms | 16.8 ms | 16.7 ms | 16.8 ms |
| Drag a note, long frames | 10% | 1.1% | 1.2% | 1.3% |

Measured on 2026-11-12 in the cloud dev container (shared CPU, the whole
stack on the same machine), production image. Frames land on 16.7 ms steps,
so 50 ms is three frames and 67 ms is four; zoom gets four because every
wheel step rescales and redraws the board.

Measured again on 2027-01-02 in a cloud container (4 shared processors of an
Intel Xeon at 2.10 GHz, 16 GB of memory, no graphics card, Chromium 159, the
whole stack on the same machine). "Before" is `main` at `ad9bf5b`, "after" has
the zoom fix below:

| Measure | Budget | Before, runs 1 / 2 / 3 | After, runs 1 / 2 / 3 |
| --- | ---: | ---: | ---: |
| Open | 6,000 ms | 2,405 / 1,936 / 2,257 ms | 2,153 / 1,822 / 1,720 ms |
| Pan, 95th percentile frame | 50 ms | 50 / 50 / 50 ms | 50 / 50 / 33.4 ms |
| Pan, long frames | 10% | 4.9 / 4.8 / 5.0% | 1.2 / 3.9 / 2.9% |
| Zoom, 95th percentile frame | 67 ms | **150 / 133.4 / 116.6 ms** | 66.6 / **83.3** / 66.6 ms |
| Zoom, long frames | 10% | **57.8 / 61.0 / 44.5%** | **10.1** / 9.8 / 8.3% |
| Drag a note, 95th percentile frame | 50 ms | 33.3 / 33.4 / 16.8 ms | 33.2 / 16.8 / 33.4 ms |
| Drag a note, long frames | 10% | 0.8 / 3.1 / 0.8% | 0.9 / 0.8 / 2.3% |

Bold is over budget: before, all three runs failed on zoom; after, one of three
passes and two miss narrowly. One run takes about 70 seconds once the image is
built; the build takes about 4 minutes. The version of 2026-11-12 (`6a67ce4`),
run on this same machine, passes three times out of three (zoom 50 ms, at most
6.5% long frames), so what is left is in the code, not the machine. Turning off
the toolbars' blur or the zoom animation did not bring it back.

These runs used the browser already on the machine and an image built
beforehand without the `apk upgrade` step (its package server was out of
reach), so `pnpm test:perf` ran rather than the whole `pnpm gate perf`.

The cause of most of the zoom time: since 2026-11-25 a wheel zoom writes the
zoom level to the canvas store on every frame, and the board, its add bar and
its drawing tools listened to the whole store, so all of them were rendered
again each time. They now listen only to the values they use
(`tests/unit/canvas-zoom-renders.test.tsx`).

The first run found, and IMP-103 fixed:

- Pan, 95th percentile 66.8 ms: every pointer move re-rendered the whole
  board, its toolbar and panels. The item layer is now memoized, the drawn
  set is recomputed only per 256-pixel step, and during a Space-drag Konva
  moves the stage itself while React follows once per step.
- Zoom and long pans blanked the board to its loading skeleton while the
  next viewport tile loaded; the items query now uses a deferred viewport,
  so the board stays on screen.

### When it runs

By hand, on a quiet machine with Docker, before merging a change to how the
canvas draws or loads (`src/features/canvas/`, `tests/perf/`) and before
merging an upgrade of React, Konva or Next.js. The pre-push hook names pushes
of the first kind. `pnpm gate all` includes it.

The release build leaves it out on purpose. The budgets say how the canvas must
feel on a person's computer; GitHub's hosted runner has no graphics card and
shares its processors, so a missed budget there would stop a release without
the code being slower, and budgets loose enough for it would catch nothing.
The stage has not been timed on a hosted runner. If it is ever to run there,
compare it with the previous commit on the same runner instead of with these
budgets.

## Production image (IMP-156)

Budget: 1 GB unpacked, checked by `pnpm gate container`. Measured on
2026-12-31 with `docker history` (Docker 29, Linux x86-64):

| | Before | After |
| --- | ---: | ---: |
| All layers, unpacked | 1,683 MB | 958 MB |
| `node_modules` | 1,410 MB | 691 MB |
| Node and Alpine (the base image) | 189 MB | 189 MB |
| `.next` | 50 MB | 43 MB |
| pnpm | 28 MB | 28 MB |
| `dist` | 4 MB | 4 MB |
| Compressed, what a server downloads | 366 MB | 231 MB |

The build now leaves out the packages' source maps and TypeScript files,
Prisma's compilers for other databases, Next's compiler and the icon package.
On Docker 29 `docker images` adds the compressed copy to the unpacked one and
shows 1.19 GB (before: 2.05 GB), which fits an earlier reading of 2.0 GB.
The build ran without the image's `apk upgrade` step, because the package
server was out of reach; that step adds only the Alpine packages that changed
since the base image.

## Small set-up memory (IMP-100)

Measured on 2026-11-12 with `docker stats`, Docker 29 on Linux x86-64, the
image built from this repository, a fresh database and one owner account.
"At rest" is two minutes after `pnpm setup:small` finished, with no one
signed in.

| Part | At rest | After sign-in and one upload |
| --- | ---: | ---: |
| app | 180 MiB | 179 MiB |
| sync | 189 MiB | 257 MiB |
| outbox-worker | 185 MiB | 176 MiB |
| scheduler | 18 MiB | 18 MiB |
| PostgreSQL | 81-88 MiB | 87 MiB |
| Redis | 7 MiB | 7 MiB |
| **Total** | **about 670 MiB** | **about 725 MiB** |

A 1 GiB server runs it with little room to spare; 2 GiB leaves room for
editing sessions and imports. The full set-up adds the Caddy gateway, the
object store and the two backup services on top of these.

