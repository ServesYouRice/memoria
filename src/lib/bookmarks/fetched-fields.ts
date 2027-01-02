import type { BookmarkContent } from "@/types/canvas";

/**
 * The `fetched` note for a link saved with its page's own title and
 * description: the refresh job may update them while they still read the same.
 * Undefined when the page gave neither.
 */
export function fetchedFields(
  page: { title?: string; description?: string } | null | undefined,
): BookmarkContent["fetched"] {
  const title = page?.title || undefined;
  const description = page?.description || undefined;
  return title || description ? { title, description } : undefined;
}
