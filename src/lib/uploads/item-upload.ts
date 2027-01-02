import { ItemType } from "@/generated/prisma/client";

const UPLOAD_URL = /^\/api\/v1\/uploads\/(c[a-z0-9]{20,})$/i;

/** The upload a picture or PDF card shows; null for every other card. */
export function itemUploadId(type: string, content: unknown): string | null {
  const { url, assetId } = (content ?? {}) as Record<string, unknown>;
  if (type === ItemType.IMAGE)
    return typeof url === "string" ? (UPLOAD_URL.exec(url)?.[1] ?? null) : null;
  if (type === ItemType.PDF)
    return typeof assetId === "string" ? assetId : null;
  return null;
}

/** The card's content showing its own copy of that upload instead. */
export function withItemUpload(
  type: string,
  content: Record<string, unknown>,
  uploadId: string,
): Record<string, unknown> {
  if (type === ItemType.IMAGE)
    return { ...content, url: `/api/v1/uploads/${uploadId}` };
  // The copy's text is read again from its own file.
  const { textStatus: _read, ...rest } = content;
  return { ...rest, assetId: uploadId };
}
