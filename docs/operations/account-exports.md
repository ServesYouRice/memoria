# Account exports

Account exports are built by the outbox worker and stored as a private,
checksummed `gzip` JSON Lines object. `POST /api/v1/users/account/exports`
returns a durable export id immediately; the status and download endpoints
never expose storage keys or storage routing details.

## Format

The current format version is `2`. Every line is an object with a
`recordType` and `value`. The first line is a `manifest`; the final line is a
`manifestEnd`. The completed export status includes the SHA-256 digest of the
complete compressed archive, and the download response repeats it in
`X-Content-SHA256` and the `Digest` header.

The manifest declares the scopes and exclusions below. Records are emitted in
stable id order, ten to a page; version metadata is fetched
without snapshots. Snapshot JSON is sliced by PostgreSQL into 256 Ki-character
chunks (at most 1 MiB of UTF-8) before it reaches the worker and is streamed
into the same version record, preserving format 2. Cancellation is checked
between pages, snapshot chunks and upload chunks. A complete snapshot is never
loaded into the worker heap. PostgreSQL still serializes JSON for each slice;
measure database CPU and latency with large histories before raising concurrency.

Included record types:

- `profile`
- `workspace`, `canvas`, `canvasItem`, and `canvasVersion`
- `itemPlacement` and `itemConnection`: layouts and labeled links whose canvas
  and referenced items are all owned by the account, including trash
- `itemReminder`: the account's own reminders, including fired and cancelled
  reminders; other people's private reminders are excluded
- `itemPageCopy`: the saved readable text of a link's page, with the address
  that was read, when it was read and any web-archive link (IMP-094); for a
  PDF card, the text read from its file, whose address is the upload path
  (IMP-113)
- `itemPageCapture`: which uploads are the picture and PDF of a saved link's
  page, when page capture is on (IMP-110); the files are upload records
- `itemTranscript` and `itemVideoNote`: a video card's transcript (pasted or
  read from its captions) and the notes kept at moments of the video
  (IMP-114)
- `canvasShare`, `comment`, `activity`, and `notificationPreference`
- `uploadMetadata`
- `uploadObjectStart`, ordered `uploadObjectChunk` records, and
  `uploadObjectEnd` for active private upload objects owned by the account
  (pictures, voice recordings and PDF files)

Password/session material, OAuth/API credentials, verification/invitation
secrets, model/integration credentials, operational logs, and derived
thumbnails are excluded. Upload chunks are base64-encoded JSON values and have
an independent byte count and SHA-256 digest in their end record.

## Budgets and lifecycle

The default input budget is 384 MiB uncompressed and the default compressed
archive budget is 256 MiB. `ACCOUNT_EXPORT_MAX_INPUT_BYTES` and
`ACCOUNT_EXPORT_MAX_ARCHIVE_BYTES` may lower or raise those limits for an
operator profile; invalid values fall back to the documented defaults. The
worker fails closed when either meter is exceeded, cleans up partial private
objects, and records a terminal failed export rather than silently truncating
the archive.

For history larger than the hosted single-file budget, an operator can fulfill
the same durable export request from a trusted checkout with the installed
dependencies and database/object-storage credentials:

```sh
pnpm exec tsx scripts/export-account.ts <export-id> <private-output-directory>
```

This writes a complete format-2 archive in a new private subdirectory (file mode
0600) and prints its path, byte size and SHA-256. It lifts total size meters only;
the same ownership filters, bounded reads, cancellation checks and checksums
apply. Allow disk space for the full compressed archive, monitor worker RSS and
database load, and transfer it privately after verifying the requester owns that
export request. The command does not install the file into the hosted download
endpoint or change export status. It removes partial output on failure; the
operator must remove successful output after delivery. Do not raise the shared
worker's size limits to fulfill a single large request.

Exports are retained for 24 hours after completion, however long they waited in
the queue. Settings lists the recent ones, so a person can leave the page and
come back for the file. Cancellation is checked
between pages and upload chunks; a cancellation request marks the export
cancelled and schedules deletion of any already-written object. A durable
delete job also removes expired output. A deletion that fails is tried for two
days, with pauses that grow to an hour, and raises an alert meanwhile.

`ACCOUNT_EXPORT_TIMEOUT_MS` (default ten minutes) limits one build. The web
process and the worker both use it and must have the same value. The files of a
cancelled export or a deleted account are deleted once more after the last
build must have ended; the worker times that by its own value, and logs a
warning when the web process had another one. See
[resource-budgets.md](resource-budgets.md) for the complete launch-scale
budget table and [observability.md](observability.md) for operational alerts.
