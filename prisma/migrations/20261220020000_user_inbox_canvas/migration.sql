-- IMP-162: the person's Inbox is recorded by id instead of found by name.
-- Expand-only: a nullable column the previous release ignores. It is filled
-- on first use, adopting the oldest private canvas named "Inbox"; no
-- existing row is rewritten here.
ALTER TABLE "User" ADD COLUMN "inboxCanvasId" TEXT;
