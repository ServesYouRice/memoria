-- IMP-170: sending saved links to the AI provider is its own choice, off
-- until the person turns it on. Expand-only: the previous release neither
-- reads nor writes this column, and the default covers its inserts.
ALTER TABLE "User" ADD COLUMN "aiEnrichLinks" BOOLEAN NOT NULL DEFAULT false;
