import { type NextRequest, NextResponse } from "next/server";
import { ItemType } from "@/generated/prisma/client";
import { auth } from "@/lib/auth";
import { getCanvasAccess, requireCanvasAccess } from "@/lib/api/auth";
import { withApiHandler } from "@/lib/api/route-handler";
import { presentsCurrentShareToken } from "@/lib/collaboration/transport-policy";
import { prisma } from "@/lib/db";
import { notFoundError, unauthorizedError } from "@/lib/errors";
import { readPrivateUploadObject } from "@/lib/uploads/private-storage";
import { enqueueUploadDeletion } from "@/lib/uploads/lifecycle";
import { resolveEmbedToken } from "@/lib/embeds/service";
import {
  EMBED_ASSET_TOKEN_PARAM,
  SHARE_TOKEN_PARAM,
} from "@/lib/embeds/assets";
import { PDF_MIME_TYPE } from "@/lib/uploads/file-types";

interface RouteContext {
  params: Promise<{ assetId: string }>;
}

async function findAsset(assetId: string) {
  const asset = await prisma.uploadAsset.findUnique({
    where: { id: assetId },
    include: {
      canvas: { select: { isPublic: true, shareToken: true, deletedAt: true } },
    },
  });
  // An upload on a canvas in Trash (IMP-132) reads as missing.
  if (!asset || asset.canvas.deletedAt) throw notFoundError("Upload", assetId);
  return asset;
}

/** How the reader came by the file; decides how long it may be cached. */
type ReadAccess = "link" | "embed" | "session";

/**
 * Who may read an upload: whoever may see its own canvas, or a canvas on
 * which a live card that shows it is placed (IMP-109). A public canvas is
 * open through its current link only, so a changed link closes its files too.
 */
async function readAccess(
  request: Request,
  asset: Awaited<ReturnType<typeof findAsset>>,
): Promise<ReadAccess> {
  const query = new URL(request.url).searchParams;
  const shareToken = query.get(SHARE_TOKEN_PARAM);
  if (presentsCurrentShareToken(asset.canvas, shareToken)) return "link";

  // A live embed token grants read access to assets of exactly its own
  // canvas. Anything else (forged, revoked, expired, other canvas) falls
  // through to the checks below.
  const embedToken = query.get(EMBED_ASSET_TOKEN_PARAM);
  if (embedToken) {
    const embed = await resolveEmbedToken(prisma, embedToken);
    if (embed?.canvasId === asset.canvasId) return "embed";
  }

  const session = await auth();
  const userId = session?.user?.email ? session.user.id : undefined;
  if (
    userId &&
    (await getCanvasAccess(asset.canvasId, userId, session!.user!.email!)) !==
      "NONE"
  ) {
    return "session";
  }

  if (userId || shareToken) {
    // Only a card of the upload's own canvas counts: a card elsewhere that
    // names this file opens nothing its maker could not already open.
    const placed = await prisma.itemPlacement.findFirst({
      where: {
        item: {
          canvasId: asset.canvasId,
          deletedAt: null,
          OR: [
            {
              type: ItemType.IMAGE,
              content: {
                path: ["url"],
                equals: `/api/v1/uploads/${asset.id}`,
              },
            },
            {
              type: ItemType.PDF,
              content: { path: ["assetId"], equals: asset.id },
            },
          ],
        },
        canvas: {
          deletedAt: null,
          OR: [
            ...(shareToken ? [{ isPublic: true, shareToken }] : []),
            ...(userId
              ? [{ userId }, { shares: { some: { recipientId: userId } } }]
              : []),
          ],
        },
      },
      select: { canvas: { select: { isPublic: true, shareToken: true } } },
    });
    if (placed) {
      return presentsCurrentShareToken(placed.canvas, shareToken)
        ? "link"
        : "session";
    }
  }

  if (!userId) throw unauthorizedError();
  throw notFoundError("Upload", asset.id);
}

export const GET = withApiHandler(
  async (request: NextRequest, { params }: RouteContext) => {
    const { assetId } = await params;
    const asset = await findAsset(assetId);
    if (asset.status !== "ACTIVE") throw notFoundError("Upload", assetId);

    const via = await readAccess(request, asset);

    const object = await readPrivateUploadObject(
      asset.storageMode,
      asset.storageKey,
    ).catch(() => {
      throw notFoundError("Upload", assetId);
    });
    // Assets read through a public link are cacheable for a short window (300s) with
    // ETag validation. This bounds Node and object storage round trips on
    // popular public links while keeping the link-revocation and asset-deletion
    // window to at most 5 minutes. The link's token is in the URL, so a shared
    // cache never answers a request without it. Reads with a session are never
    // kept by a shared cache, also not on a public canvas.
    // Embed-token reads are never stored: revocation must take effect at once.
    const cacheControl =
      via === "link"
        ? "public, max-age=300, must-revalidate"
        : via === "embed"
          ? "private, no-store"
          : "private, max-age=0, must-revalidate";

    // A PDF (IMP-113) is untrusted: it opens only as its own page, in the
    // browser's viewer in a new tab, or as a download (`?download=1`). No
    // other site may load it as a resource, and it is never framed (the
    // security headers on every response refuse framing).
    const isPdf = asset.mimeType === PDF_MIME_TYPE;
    const download =
      isPdf && new URL(request.url).searchParams.get("download") === "1";
    const headers: Record<string, string> = {
      "content-type": asset.mimeType,
      "cache-control": cacheControl,
      etag: object.etag,
      "x-content-type-options": "nosniff",
      "content-disposition": `${download ? "attachment" : "inline"}; filename*=UTF-8''${encodeURIComponent(asset.filename)}`,
    };
    if (isPdf) headers["cross-origin-resource-policy"] = "same-origin";
    if (object.contentLength !== undefined) {
      headers["content-length"] = String(object.contentLength);
    }
    if (request.headers.get("if-none-match") === object.etag) {
      await object.body.cancel();
      return new NextResponse(null, { status: 304, headers });
    }

    return new NextResponse(object.body, {
      headers: {
        ...headers,
      },
    });
  },
);

export const DELETE = withApiHandler(
  async (_request: NextRequest, { params }: RouteContext) => {
    const session = await auth();
    if (!session?.user?.id || !session.user.email) throw unauthorizedError();
    const { assetId } = await params;
    const asset = await findAsset(assetId);
    await requireCanvasAccess(
      asset.canvasId,
      session.user.id,
      session.user.email,
      "OWNER",
    );

    // An upload still being written answers 409 (ConflictError).
    const deleted = await prisma.$transaction((tx) =>
      enqueueUploadDeletion(tx, asset.id, { inProgress: "conflict" }),
    );
    return NextResponse.json(
      {
        success: true,
        status: deleted.status === "DELETED" ? "deleted" : "deleting",
      },
      { status: 202 },
    );
  },
);
