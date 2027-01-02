-- Which uploads a saved version or a checkpoint names, so that the daily sweep
-- of unused pictures reads each snapshot once instead of every day.
-- Expand-only: nullable columns without a default, so no row is rewritten and
-- the previous release ignores them. NULL means "not read yet"; the sweep
-- fills them in as it needs them.
ALTER TABLE "CanvasVersion" ADD COLUMN "uploadIds" TEXT[];
ALTER TABLE "WorkspaceCheckpoint" ADD COLUMN "uploadIds" TEXT[];
