# Backup and recovery

The deployment operator owns recovery. Production targets an RPO of one hour
and an RTO of four hours. The reference stack writes database dumps, upload
archives, inventories, and authenticated manifests to a separate backup
account and bucket; the local S3-compatible service in Docker Compose is never the backup target.

## Cloudflare R2

Production object storage is Cloudflare R2. Set `S3_ENDPOINT` to
`https://<account-id>.r2.cloudflarestorage.com`, `S3_BUCKET`, and the R2 API
token as `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY`. `UPLOADS_PUBLIC_URL` is
the public bucket domain for public images only; private images and exports
are served through authenticated routes. Local and self-host stacks keep the
SeaweedFS defaults from `.env.example`.

All application S3 clients come from `src/lib/uploads/s3-client.mjs`: region
`auto` for R2 endpoints, path-style addressing only for other custom
endpoints, and `WHEN_REQUIRED` request/response checksums. The backup, restore,
and freshness scripts export `AWS_REQUEST_CHECKSUM_CALCULATION` and
`AWS_RESPONSE_CHECKSUM_VALIDATION` as `when_required` and uses region `auto`
when `BACKUP_S3_ENDPOINT` or `S3_ENDPOINT` is an R2 endpoint.

## Automatic backup

Before `setup:selfhost`, provision the off-host bucket with object versioning
enabled and a lifecycle of at least 35 days. Configure `BACKUP_BUCKET`,
`BACKUP_S3_REGION`, dedicated `BACKUP_S3_ACCESS_KEY_ID` and
`BACKUP_S3_SECRET_ACCESS_KEY` credentials, optional `BACKUP_S3_ENDPOINT`, and a
distinct `BACKUP_MANIFEST_HMAC_KEY`. `BACKUP_S3_SSE` defaults to `AES256` and
must remain enabled in production.

The default Compose stack runs two independent services:

- `backup` snapshots PostgreSQL and the private object bucket immediately and
  then every 3,600 seconds. It refuses a same-endpoint production destination,
  requires versioning, encrypts uploads, and publishes the authenticated
  manifest last as the completion marker.
- `backup-monitor` queries the off-host bucket every 15 minutes. It fails and
  increments the shared freshness counter if no completed manifest exists or
  the newest one is older than 5,400 seconds.

Alerting consumes both the last-success timestamp and the independent failure
counter. A prefix without a manifest, checksum, and valid HMAC is incomplete
and must never be restored.

## Isolated restore drill

Select the exact newest completion marker, not merely a date. For example:

```bash
aws s3api list-objects-v2 \
  --bucket "$BACKUP_BUCKET" \
  --prefix daily/ \
  --query 'reverse(sort_by(Contents[?contains(Key, `manifest-`) && ends_with(Key, `.json`)], &LastModified))[0].Key' \
  --output text
```

Set that value as `RESTORE_MANIFEST_KEY`, then run the disposable stack:

```bash
docker compose --env-file .env.selfhost -f docker-compose.restore.yml up \
  --build --abort-on-container-exit --exit-code-from restore-runner \
  --attach restore-runner
docker compose -f docker-compose.restore.yml cp \
  restore-runner:/evidence/restore-report.md ./restore-report.md
```

`--attach restore-runner` is required: without it, the one-shot
`restore-minio-init` job exiting aborts the whole stack before the runner
finishes.

The runner restores the exact authenticated manifest into isolated PostgreSQL
and MinIO services, stops on the first SQL error, verifies every archive and
object inventory hash, and records measured RPO/RTO. The drill exits nonzero if
RPO exceeds one hour or RTO exceeds four hours. Preserve the sanitized report
and log, then remove the isolated stack and its volumes.

Start a temporary app instance against the restored targets and verify login,
an authorized canvas read, representative private image reads, one canvas
write, and one upload/delete cycle. Confirm unauthorized asset reads still
fail. Never point `docker-compose.restore.yml` at production targets.

## Incident recovery

Keep production read-only while validating the candidate restore. If validation
passes, rotate database, S3, session, backup-manifest, email, and operator
tokens before switching traffic. Replace the record encryption key only as
described under "Encryption keys", never by overwriting it. If validation fails, keep the old
environment isolated, restore the preceding exact completed manifest, or apply
a forward fix. Do not merge partial database and object snapshots.

## Encryption keys

Two kinds of secret need different care after a restore (IMP-165):

- **Replaceable credentials** unlock a service and protect nothing already
  stored: database and S3 passwords, `AUTH_SECRET` sessions, operator and cron
  tokens, `BACKUP_MANIFEST_HMAC_KEY`, and email provider keys. Replace them
  freely.
- **Record keys** are needed to read data inside the backup.
  `MODEL_CREDENTIAL_ENCRYPTION_KEY` encrypts saved AI keys, webhook signing
  secrets and the links in queued emails (invites, password resets,
  verification). Each stored value names its key version (`v1`, `v2`, ...).
  Without that version's key, those values cannot be read. Two-factor secrets
  are encrypted by the auth library with `AUTH_SECRET`; replacing it signs
  everyone out and makes them set up two-factor again.

Keep every record key version in the secret manager, separately from the
backups, for as long as any retained backup was taken while it was in use.
Note in the secret manager which backups each version covers.

To replace the record key:

1. Pick the next version. Set the old key in `MODEL_CREDENTIAL_PREVIOUS_KEYS`
   as `v1:<old key>` (comma-separated for more), the new key in
   `MODEL_CREDENTIAL_ENCRYPTION_KEY` and `MODEL_CREDENTIAL_ENCRYPTION_KEY_VERSION=v2`.
   Deploy every process (app, worker, sync server) with the same values. New
   values use `v2`; old ones, including queued emails, still read with `v1`.
2. Run `pnpm exec tsx scripts/rotate-secret-key.ts --convert`. It re-encrypts
   stored values in small batches and only replaces a value nobody changed in
   the meantime, so it is safe to stop and run again. It prints counts only.
3. Run `pnpm exec tsx scripts/rotate-secret-key.ts` until it reports no `v1`
   records and "could not be read" is 0.
4. Remove `v1` from `MODEL_CREDENTIAL_PREVIOUS_KEYS` only after that, and after
   the last backup taken before step 3 has expired. Keep the `v1` key in the
   secret manager until then.

To restore a backup, deploy it with the key versions it names: the current key
plus each older version in `MODEL_CREDENTIAL_PREVIOUS_KEYS`. Then rotate as
above if the key may have been exposed.
