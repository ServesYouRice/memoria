# Failure drills

`pnpm drill` breaks the production image on purpose and measures what people
would notice. It needs Docker and no browser. Each drill gets a new stack
(`docker-compose.e2e.yml`, project `memoria-drill`) and a new database, and
removes both at the end. The ports are those of the browser tests, so the two
cannot run at the same time.

```bash
pnpm drill                      # all three; builds the image first
pnpm drill cache                # one: migration, export or cache
pnpm drill export --skip-image-build --keep   # reuse the image, keep the stack
```

`MEMORIA_E2E_IMAGE` names the image to use. `MEMORIA_DRILL_NEXT_IMAGE` names
the "new release" of the migration drill; with the image that runs now in the
first and the coming one in the second, the drill rehearses a real rollout.

A drill ends with a table and exits with an error when a line does not hold.
Nothing runs the drills by itself. Run `migration` before a release whose
migration does more than add a column, `export` after a change to the outbox or
the export, and `cache` after a change to Redis use or the sync server.

## Results of 2026-12-31

On the production image, with everything on one machine with 4 processors
(Docker 29, Linux x86-64). Every line held after the fix named below.

### A migration that fails halfway

The image from before this change served as the old release, the new image as
the new one, which carried one more migration. The old release
created a note every 0.15 seconds or so throughout.

| Measured | Result |
| --- | --- |
| Fails halfway, written between `BEGIN` and `COMMIT` | nothing of it stays |
| Fails halfway, without them | the statements before the failure stay |
| Running it again without a decision | refused (P3009) |
| New release until the migration is repaired | readiness 503, no traffic |
| New release after the repair | ready at once, without a restart |
| Written by the new release, read by the old one | works |
| Old release through all of it | 119 writes accepted and stored, none refused, always ready |

What to do when it happens is in
[DEPLOYMENT.md](../../DEPLOYMENT.md#when-a-migration-fails-halfway).

### A very large export while password mails wait

One account with about 345 MiB to export (62 saved versions of 5 MiB, 30 files
of 1 MiB; the limit is 384 MiB) and three smaller ones exported at the same
time, while 40 people at once and then one after the other asked for a password
reset.

| Measured | Result |
| --- | --- |
| Large export finished | after 48 s, 198 MiB compressed, checksum matches |
| Worker memory | 194 MiB idle, 496 MiB at most |
| PostgreSQL | 212 MiB idle, 311 MiB at most; 1.8 processors at most; 25 connections |
| Longest open database transaction | 6.7 s |
| Reset mail with no export running | median 0.4 s, slowest 0.4 s |
| Reset mail during the exports | median 1.0 s, slowest 1.5 s |

The mails went to a capture service, so a mail provider's own delay is not in
these times. The worker needs a memory limit above 500 MiB for this.

### The cache restarts or is emptied while people edit

Two people typed in one canvas through different sync replicas, eight notes a
second together, while a third client wrote over HTTP.

| Fault | Ready again after the cache is back | Slowest edit to reach the other person |
| --- | --- | --- |
| Emptied | 1.0 s | 0.1 s |
| Restarted | 1.0 s | 0.1 s |
| Gone for 20 s, then a new empty one | 2.0 s | 0.2 s |

- Edits lost: 0 of 648 (550 typed, 98 over HTTP), checked in both editors, in the stored document and in the
  item rows.
- Editing in the open canvas goes on without the cache. The web process takes
  itself out of traffic, so pages and HTTP writes are refused until it is back
  (51 of 149 in the run); nobody is signed out.
- Found and fixed: a write refused while the cache was unreachable was told to
  try again after the whole limit window (60 seconds here, 15 minutes at
  sign-in), although the cache was back within seconds. It is now 5 seconds.
