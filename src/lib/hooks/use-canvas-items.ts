/**
 * Canvas Items Data Hooks
 *
 * TanStack Query hooks for managing canvas items (notes, bookmarks, etc.).
 * Provides CRUD operations with optimistic updates and cache management.
 *
 * @module lib/hooks/use-canvas-items
 *
 * ## Architecture
 * Per ADR-0005 (State Management Policy):
 * - Server-persisted item data is managed here with TanStack Query
 * - Ephemeral UI state (selection, drag) is in Zustand store
 *
 * Per ADR-0009 (Autosave Delta Updates):
 * - Optimistic concurrency control with version numbers
 * - Automatic cache invalidation on mutations
 * - Version mismatch handling with data refetch
 *
 * ## Viewport-Based Loading
 * Supports efficient pagination for large canvases by loading only visible items:
 * ```typescript
 * useCanvasItems(canvasId, undefined, {
 *   minX: viewportX,
 *   maxX: viewportX + viewportWidth,
 *   minY: viewportY,
 *   maxY: viewportY + viewportHeight,
 *   limit: 100
 * });
 * ```
 *
 * @see {@link useCanvasHistory} for undo/redo with items
 */

import {
  apiFetch,
  ApiError,
  isVersionConflict,
  loginRedirectHeld,
} from "@/lib/api/fetch-client";
import {
  useMutation,
  useInfiniteQuery,
  useSuspenseQuery,
  useQueryClient,
  hashKey,
} from "@tanstack/react-query";
import { nanoid } from "nanoid";
import { toast } from "sonner";
import { type ItemType, type CanvasItem } from "@/types/canvas";
import type { QueryClient } from "@tanstack/react-query";
import {
  type CreateCanvasItemInput,
  type UpdateCanvasItemInput,
  type DeleteCanvasItemInput,
} from "@/lib/validation/canvas-item";
import {
  canvasItemListResponseSchema,
  type CanvasItemListResponse,
} from "@/lib/api/response-schemas";
import { canvasIndexKeys } from "@/lib/hooks/use-canvas-index";
import { useCanvasDocument } from "@/lib/hooks/use-canvas-document";
import type { CanvasDocumentSession } from "@/lib/collaboration/sync/client-session";
import type { CanvasItemState } from "@/lib/collaboration/sync/document-items";
import { RESOURCE_BUDGETS } from "@/lib/policy/resource-budgets";

/**
 * Viewport parameters for viewport-based loading
 */
export interface ViewportParams {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  limit?: number;
  offset?: number;
  tags?: string[];
}

/**
 * API client functions
 */
/**
 * The canvas's committed-event revision, read before an item load. Read
 * before the items, it is never later than the data that load returned, so
 * replaying the events after it skips nothing.
 */
export interface CanvasEventSeed {
  /** Global `CanvasEvent.sequence` cursor for the events route. */
  cursor: string;
  /** Per-canvas item event number at the same moment. */
  canvasSequence: string;
}

async function readCanvasEventSeed(
  canvasId: string,
): Promise<CanvasEventSeed | null> {
  try {
    const response = await apiFetch(
      `/api/v1/canvas-items/summary?${new URLSearchParams({
        canvasId,
        revisionOnly: "1",
      })}`,
    );
    if (!response.ok) return null;
    const body = (await response.json()) as {
      revision?: unknown;
      canvasRevision?: unknown;
    };
    const isCursor = (value: unknown): value is string =>
      typeof value === "string" && /^\d+$/.test(value);
    if (!isCursor(body.revision) || !isCursor(body.canvasRevision)) return null;
    return { cursor: body.revision, canvasSequence: body.canvasRevision };
  } catch {
    // Without a seed the first replay starts from the beginning.
    return null;
  }
}

/**
 * Where a new collaboration session of `canvasId` starts replaying: the
 * earliest seed among the canvas's cached item lists, so no list on screen is
 * older than it. Null when no cached list carries one.
 */
export function getCanvasEventSeed(
  queryClient: QueryClient,
  canvasId: string,
): CanvasEventSeed | null {
  let earliest: CanvasEventSeed | null = null;
  for (const [, data] of queryClient.getQueriesData<{
    eventSeed?: CanvasEventSeed | null;
  }>({ queryKey: canvasItemKeys.list(canvasId) })) {
    const seed = data?.eventSeed;
    if (seed && (!earliest || BigInt(seed.cursor) < BigInt(earliest.cursor)))
      earliest = seed;
  }
  return earliest;
}

const api = {
  async listItems(
    canvasId: string,
    type?: ItemType,
    viewport?: ViewportParams,
  ) {
    // Read before the items, never after: see `CanvasEventSeed`.
    const eventSeed = await readCanvasEventSeed(canvasId);
    const buildParams = (
      offset?: number,
      limit?: number,
      cursor?: string | null,
    ) => {
      const params = new URLSearchParams({ canvasId });
      if (type) params.set("type", type);

      if (viewport) {
        params.set("minX", viewport.minX.toString());
        params.set("maxX", viewport.maxX.toString());
        params.set("minY", viewport.minY.toString());
        params.set("maxY", viewport.maxY.toString());
        if (viewport.tags?.length) {
          viewport.tags.forEach((tag) => params.append("tag", tag));
        }
      }

      if (cursor) {
        params.set("cursor", cursor);
      } else if (offset !== undefined) {
        params.set("offset", offset.toString());
      }
      if (limit !== undefined) params.set("limit", limit.toString());

      return params;
    };

    const fetchPage = async (
      offset?: number,
      limit?: number,
      cursor?: string | null,
    ): Promise<CanvasItemListResponse> => {
      const response = await apiFetch(
        `/api/v1/canvas-items?${buildParams(offset, limit, cursor)}`,
      );
      if (!response.ok) throw new Error("Failed to fetch items");
      const raw = await response.json();
      return canvasItemListResponseSchema.parse(raw);
    };

    const firstPage = await fetchPage(viewport?.offset, viewport?.limit);
    const items: CanvasItem[] = firstPage.items as unknown as CanvasItem[];
    let total = firstPage.total;
    let offset = firstPage.offset ?? 0;
    let limit = firstPage.limit ?? items.length;
    let hasMore = firstPage.hasMore;
    let nextCursor = firstPage.nextCursor;

    // A viewport query intentionally keeps one bounded page in memory. The
    // accessible organizer owns explicit cursor pagination; eagerly walking a
    // viewport's `hasMore` cursor would silently turn a 250-item page back
    // into a full-canvas hydration.
    if (!viewport && hasMore) {
      const pageLimit = limit || 100;
      let pageCount = 1;

      while (hasMore && pageCount < 100) {
        const nextPage = await fetchPage(
          nextCursor ? undefined : items.length,
          pageLimit,
          nextCursor,
        );
        if (nextPage.items.length === 0) {
          break;
        }
        items.push(...(nextPage.items as unknown as CanvasItem[]));
        total = nextPage.total;
        hasMore = nextPage.hasMore;
        nextCursor = nextPage.nextCursor;
        pageCount += 1;
        if (items.length > RESOURCE_BUDGETS.canvas.maxItems) {
          throw new Error("Canvas exceeds the supported item capacity");
        }
      }

      if (hasMore) throw new Error("Canvas exceeds the safe item page limit");

      offset = 0;
      limit = items.length;
    }

    return {
      items,
      total,
      offset,
      limit,
      nextCursor: hasMore ? nextCursor : null,
      hasMore,
      truncatedByBytes: firstPage.truncatedByBytes,
      eventSeed,
    };
  },

  async listItemPage(
    canvasId: string,
    cursor: string | null,
    limit = 50,
  ): Promise<CanvasItemListResponse> {
    const params = new URLSearchParams({
      canvasId,
      limit: String(limit),
    });
    if (cursor) params.set("cursor", cursor);
    const response = await apiFetch(`/api/v1/canvas-items?${params}`);
    if (!response.ok) throw new Error("Failed to fetch accessible items");
    return canvasItemListResponseSchema.parse(await response.json());
  },

  async getItem(itemId: string) {
    const response = await apiFetch(`/api/v1/canvas-items/${itemId}`);
    if (!response.ok) {
      throw new ApiError(response.status, "Failed to fetch item");
    }

    return response.json() as Promise<CanvasItem>;
  },

  async getItemsByIds(canvasId: string, itemIds: string[]) {
    const params = new URLSearchParams({
      canvasId,
      ids: itemIds.join(","),
    });
    const response = await apiFetch(`/api/v1/canvas-items?${params}`);
    if (!response.ok) {
      throw new ApiError(
        response.status,
        "Failed to hydrate committed canvas items",
      );
    }
    const payload = (await response.json()) as { items?: unknown };
    if (!Array.isArray(payload.items)) {
      throw new Error("Invalid committed item hydration response");
    }
    return payload.items as CanvasItem[];
  },

  async createItem(input: CreateCanvasItemInput) {
    const response = await apiFetch("/api/v1/canvas-items", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    });

    if (!response.ok) {
      const error = await response.json();
      throw new Error(error.detail || "Failed to create item");
    }

    return response.json() as Promise<CanvasItem>;
  },

  async updateItem(itemId: string, input: UpdateCanvasItemInput) {
    const response = await apiFetch(`/api/v1/canvas-items/${itemId}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    });

    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw new ApiError(
        response.status,
        error.detail || "Failed to update item",
        {
          problemType: error.type,
          code: error.code || error.extensions?.code,
        },
      );
    }

    return response.json() as Promise<CanvasItem>;
  },

  async deleteItem(itemId: string, input: DeleteCanvasItemInput) {
    const response = await apiFetch(`/api/v1/canvas-items/${itemId}`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    });

    if (!response.ok) {
      const error = await response.json();
      throw new Error(error.detail || "Failed to delete item");
    }

    return response.json();
  },

  async restoreItem(itemId: string, version: number) {
    const response = await apiFetch(`/api/v1/trash`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ itemId, version }),
    });

    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw new Error(error.detail || "Failed to restore item");
    }

    return response.json();
  },
};

/**
 * Query keys factory
 */
export const canvasItemKeys = {
  all: ["canvas-items"] as const,
  lists: () => [...canvasItemKeys.all, "list"] as const,
  // Only defined filters become own keys. TanStack's partial matching checks
  // every key of a filter object, so `viewport: undefined` would never match
  // the board's viewport query; hashes are unchanged because hashing already
  // drops undefined values.
  list: (canvasId: string, type?: ItemType, viewport?: ViewportParams) =>
    [
      ...canvasItemKeys.lists(),
      {
        canvasId,
        ...(type !== undefined ? { type } : {}),
        ...(viewport !== undefined ? { viewport } : {}),
      } as { canvasId: string; type?: ItemType; viewport?: ViewportParams },
    ] as const,
  detail: (itemId: string) =>
    [...canvasItemKeys.all, "detail", itemId] as const,
};

export interface CommittedCanvasItemEvent {
  schemaVersion: 1;
  cursor: string;
  operation: "created" | "updated" | "deleted";
  entity: { type: "canvas-item"; id: string; version: number };
}

/**
 * Hydrate a committed-event burst in bounded chunks, then update every list
 * cache in one pass. Repeated events for an item collapse to the newest cursor.
 */
export async function mergeCommittedCanvasItemEvents(
  queryClient: QueryClient,
  canvasId: string,
  events: CommittedCanvasItemEvent[],
): Promise<void> {
  const latestEvents = newestCommittedEvents(events);
  const hydrationEvents = latestEvents.filter(
    (event) => event.operation !== "deleted",
  );
  const hydratedItems: CanvasItem[] = [];

  for (let offset = 0; offset < hydrationEvents.length; offset += 100) {
    const ids = hydrationEvents
      .slice(offset, offset + 100)
      .map((event) => event.entity.id);
    hydratedItems.push(...(await api.getItemsByIds(canvasId, ids)));
  }

  const hydratedById = new Map(
    hydratedItems.map((item) => [item.id, item] as const),
  );
  for (const event of hydrationEvents) {
    const item = hydratedById.get(event.entity.id);
    if (item && item.version < event.entity.version) {
      throw new Error(
        `Committed item ${event.entity.id} was hydrated below version ${event.entity.version}`,
      );
    }
  }

  applyCommittedCanvasItemBatch(queryClient, latestEvents, hydratedById);
}

/** Compatibility helper for isolated event consumers and focused tests. */
export async function mergeCommittedCanvasItemEvent(
  queryClient: QueryClient,
  event: CommittedCanvasItemEvent,
): Promise<void> {
  if (event.operation === "deleted") {
    applyCommittedCanvasItemBatch(queryClient, [event], new Map());
    return;
  }

  try {
    const item = await api.getItem(event.entity.id);
    if (item.version < event.entity.version) {
      throw new Error(
        `Committed item ${event.entity.id} was hydrated below version ${event.entity.version}`,
      );
    }
    applyCommittedCanvasItemBatch(
      queryClient,
      [event],
      new Map([[item.id, item]]),
    );
  } catch (error) {
    // A create/update event can race a deletion. A durable 404 is the
    // corresponding tombstone; authorization and transient failures bubble to
    // the snapshot recovery path.
    if (error instanceof ApiError && error.status === 404) {
      applyCommittedCanvasItemBatch(queryClient, [event], new Map());
      return;
    }
    throw error;
  }
}

function newestCommittedEvents(
  events: CommittedCanvasItemEvent[],
): CommittedCanvasItemEvent[] {
  const newest = new Map<string, CommittedCanvasItemEvent>();
  for (const event of events) {
    const current = newest.get(event.entity.id);
    if (!current || BigInt(event.cursor) > BigInt(current.cursor)) {
      newest.set(event.entity.id, event);
    }
  }
  return Array.from(newest.values()).sort((left, right) =>
    BigInt(left.cursor) < BigInt(right.cursor) ? -1 : 1,
  );
}

/**
 * Whether a new item belongs in the item list cached under `queryKey`:
 * the list's canvas, type filter and viewport window (by the same edge
 * intersection the list route uses). "unknown" when the key's filters cannot
 * be checked here (tag filters); such a list is refetched instead.
 */
function listAcceptsItem(
  queryKey: readonly unknown[],
  item: CanvasItem,
): boolean | "unknown" {
  const filter = queryKey[2] as
    | { canvasId?: string; type?: ItemType; viewport?: ViewportParams }
    | undefined;
  if (!filter || typeof filter !== "object") return "unknown";
  if (filter.canvasId !== item.canvasId) return false;
  if (filter.type !== undefined && filter.type !== item.type) return false;
  const viewport = filter.viewport;
  if (!viewport) return true;
  if (viewport.tags?.length) return "unknown";
  const bounds = [viewport.minX, viewport.maxX, viewport.minY, viewport.maxY];
  const geometry = [item.positionX, item.positionY, item.width, item.height];
  if (![...bounds, ...geometry].every(Number.isFinite)) return "unknown";
  return (
    item.positionX + item.width >= viewport.minX &&
    item.positionX <= viewport.maxX &&
    item.positionY + item.height >= viewport.minY &&
    item.positionY <= viewport.maxY
  );
}

function applyCommittedCanvasItemBatch(
  queryClient: QueryClient,
  events: CommittedCanvasItemEvent[],
  hydratedById: Map<string, CanvasItem>,
): void {
  const tombstones = new Map<string, number>();
  const incoming = new Map<string, CanvasItem>();

  for (const event of events) {
    const item = hydratedById.get(event.entity.id);
    if (event.operation === "deleted" || !item) {
      tombstones.set(event.entity.id, event.entity.version);
    } else {
      incoming.set(item.id, item);
    }
  }

  for (const [itemId, version] of tombstones) {
    const cached = queryClient.getQueryData<CanvasItem>(
      canvasItemKeys.detail(itemId),
    );
    if (!cached || cached.version <= version) {
      queryClient.removeQueries({ queryKey: canvasItemKeys.detail(itemId) });
    }
  }
  for (const item of incoming.values()) {
    const cached = queryClient.getQueryData<CanvasItem>(
      canvasItemKeys.detail(item.id),
    );
    if (!cached || cached.version <= item.version) {
      queryClient.setQueryData(canvasItemKeys.detail(item.id), item);
    }
  }

  const mergeItems = (items: CanvasItem[], seen: Set<string>) => {
    let changed = false;
    let removed = 0;
    const merged = items.flatMap((item) => {
      seen.add(item.id);
      const tombstoneVersion = tombstones.get(item.id);
      if (tombstoneVersion !== undefined && item.version <= tombstoneVersion) {
        changed = true;
        removed += 1;
        return [];
      }
      const replacement = incoming.get(item.id);
      if (replacement && item.version <= replacement.version) {
        if (replacement !== item) changed = true;
        return [replacement];
      }
      return [item];
    });
    return { items: merged, changed, removed };
  };

  type ListCache =
    | { items?: CanvasItem[] }
    | {
        pages?: Array<{
          items: CanvasItem[];
          total?: number;
          hasMore?: boolean;
        }>;
        pageParams?: unknown[];
      }
    | undefined;

  const refetch = new Set<string>();
  const updateList = (
    queryKey: readonly unknown[],
    old: ListCache,
  ): ListCache => {
    const seen = new Set<string>();
    // New items go only into lists of their canvas and windows that hold
    // them; updates and deletions of listed items apply everywhere.
    const unseenFor = () => {
      const added: CanvasItem[] = [];
      for (const item of incoming.values()) {
        if (seen.has(item.id)) continue;
        const accepts = listAcceptsItem(queryKey, item);
        if (accepts === true) added.push(item);
        else if (accepts === "unknown") refetch.add(hashKey(queryKey));
      }
      return added;
    };

    // The accessible item list is an infinite (cursor-paged) query; keep it
    // in step with live events like the board's flat list.
    if (old && "pages" in old && Array.isArray(old.pages)) {
      let changed = false;
      let removed = 0;
      const pages = old.pages.map((page) => {
        const result = mergeItems(page.items, seen);
        changed ||= result.changed;
        removed += result.removed;
        return result.changed ? { ...page, items: result.items } : page;
      });
      const added = unseenFor();
      const last = pages[pages.length - 1];
      // Unseen items belong at the end; only append once every page is
      // loaded, otherwise the next page fetch will return them.
      const appended = last && !last.hasMore ? added.length : 0;
      if (last && appended > 0) {
        pages[pages.length - 1] = {
          ...last,
          items: [...last.items, ...added],
        };
        changed = true;
      }
      if (!changed) return old;
      const first = pages[0];
      if (first && typeof first.total === "number") {
        pages[0] = {
          ...first,
          total: Math.max(0, first.total + added.length - removed),
        };
      }
      return { ...old, pages };
    }

    if (!old || !("items" in old) || !old.items) return old;
    const result = mergeItems(old.items, seen);
    const items = result.items;
    let changed = result.changed;
    for (const item of unseenFor()) {
      items.push(item);
      changed = true;
    }

    return changed ? { ...old, items } : old;
  };

  for (const [queryKey, old] of queryClient.getQueriesData<ListCache>({
    queryKey: canvasItemKeys.lists(),
  })) {
    const next = updateList(queryKey, old);
    if (next !== old) queryClient.setQueryData(queryKey, next);
  }
  if (refetch.size > 0) {
    void queryClient.invalidateQueries({
      queryKey: canvasItemKeys.lists(),
      predicate: (query) => refetch.has(query.queryHash),
    });
  }
}

const OFFLINE_PLACEHOLDER = "offlinePlaceholder";

/**
 * IMP-045: a canvas reloaded without a network renders from its device copy.
 * The item page cannot load then; an empty placeholder page keeps the
 * suspense query from throwing the canvas into its error boundary. The same
 * goes for an open canvas whose login has ended.
 */
export async function listItemsOrOfflinePlaceholder(
  canvasId: string,
  type?: ItemType,
  viewport?: ViewportParams,
) {
  try {
    return await api.listItems(canvasId, type, viewport);
  } catch (error) {
    const offline =
      typeof navigator !== "undefined" &&
      navigator.onLine === false &&
      error instanceof TypeError;
    const signedOut =
      error instanceof ApiError && error.status === 401 && loginRedirectHeld();
    if (!offline && !signedOut) throw error;
    return {
      items: [] as CanvasItem[],
      total: 0,
      offset: 0,
      limit: 0,
      nextCursor: null,
      hasMore: false,
      truncatedByBytes: false,
      [OFFLINE_PLACEHOLDER]: true as const,
    };
  }
}

/**
 * Fetch all items for a canvas with optional type filtering and viewport pagination
 *
 * Retrieves canvas items with optional viewport-based pagination for efficient
 * rendering of large canvases. Supports filtering by item type (note, bookmark, etc.).
 *
 * @param canvasId - The canvas to fetch items from
 * @param type - Optional filter by item type (note, bookmark, etc.)
 * @param viewport - Optional viewport bounds for spatial pagination
 * @returns TanStack Query result with items array and pagination metadata
 *
 * @example
 * ```typescript
 * // Load all items
 * const { data, isLoading } = useCanvasItems('canvas-123');
 *
 * // Load only notes
 * const { data } = useCanvasItems('canvas-123', 'note');
 *
 * // Load items in viewport (efficient for large canvases)
 * const { data } = useCanvasItems('canvas-123', undefined, {
 *   minX: viewportX,
 *   maxX: viewportX + viewportWidth,
 *   minY: viewportY,
 *   maxY: viewportY + viewportHeight,
 *   limit: 100
 * });
 * ```
 */
export function useCanvasItems(
  canvasId: string,
  type?: ItemType,
  viewport?: ViewportParams,
) {
  return useSuspenseQuery({
    queryKey: canvasItemKeys.list(canvasId, type, viewport),
    queryFn: () => listItemsOrOfflinePlaceholder(canvasId, type, viewport),
    // An offline placeholder is replaced as soon as the network is back.
    staleTime: (query) =>
      query.state.data && OFFLINE_PLACEHOLDER in query.state.data
        ? 0
        : 5 * 60 * 1000,
  });
}

/** Cursor-paginated full records for the always-present accessible DOM view. */
export function useAccessibleCanvasItems(canvasId: string, enabled = true) {
  return useInfiniteQuery({
    queryKey: [...canvasItemKeys.list(canvasId), "accessible"] as const,
    initialPageParam: null as string | null,
    queryFn: ({ pageParam }) =>
      api.listItemPage(
        canvasId,
        pageParam,
        RESOURCE_BUDGETS.canvas.accessiblePageItems,
      ),
    enabled: enabled && Boolean(canvasId),
    getNextPageParam: (lastPage) =>
      lastPage.hasMore ? lastPage.nextCursor || undefined : undefined,
  });
}

/**
 * IMP-042: while the canvas's collaborative document is open and writable,
 * item writes go through the document; the sync server validates and stores
 * each change, keeps the rows in step, and records the committed events that
 * refresh these caches. Without a writable document, and for items the
 * document does not hold yet, writes use the HTTP API.
 *
 * Each mutation picks its route once, in `onMutate`, and `mutationFn` reads
 * it back through the variables object.
 */
type WriteRoute = "document" | "http";
const writeRoutes = new WeakMap<object, WriteRoute>();
const serverCreates = new WeakSet<object>();

/**
 * Marks a new item that only the server can finish, such as a pasted picture
 * that gets its own copy of the file: it goes over HTTP even while the
 * document is open.
 */
export function createOnServer<T extends CreateCanvasItemInput>(input: T): T {
  serverCreates.add(input);
  return input;
}

function chooseWriteRoute(
  variables: object,
  session: CanvasDocumentSession | null,
  target: { canvasId: string } | { itemId: string },
): WriteRoute {
  const route: WriteRoute =
    session?.acceptsWrites &&
    !serverCreates.has(variables) &&
    ("itemId" in target
      ? session.hasItem(target.itemId)
      : target.canvasId === session.canvasId)
      ? "document"
      : "http";
  writeRoutes.set(variables, route);
  return route;
}

/**
 * IMP-045: a document write must run at once, also offline, where it is
 * kept on this device until the sync server stores it. React Query would
 * otherwise pause the mutation until the browser reports a network. With a
 * document open, an HTTP-routed write made offline therefore fails at once
 * (the board reports it as offline) instead of waiting unseen; without a
 * document, item writes keep the default.
 */
function itemWriteNetworkMode(
  session: CanvasDocumentSession | null,
): "offlineFirst" | "online" {
  return session ? "offlineFirst" : "online";
}

function findCachedItem(
  queryClient: QueryClient,
  itemId: string,
): CanvasItem | undefined {
  return (
    queryClient.getQueryData<CanvasItem>(canvasItemKeys.detail(itemId)) ||
    queryClient
      .getQueriesData<{ items?: CanvasItem[] }>({
        queryKey: canvasItemKeys.lists(),
      })
      .flatMap(([, data]) => data?.items || [])
      .find((item) => item.id === itemId)
  );
}

/** The item a document write produced, with row metadata from the cache. */
function documentItem(
  canvasId: string,
  state: CanvasItemState,
  base: CanvasItem | undefined,
): CanvasItem {
  const now = new Date();
  return {
    ...(base ?? {
      version: 1,
      deletedAt: null,
      createdById: "",
      updatedById: null,
      deletedById: null,
      createdAt: now,
    }),
    ...state,
    canvasId,
    content: state.content as CanvasItem["content"],
    updatedAt: now,
  };
}

/**
 * Create a new canvas item
 *
 * OPTIMIZED: Issue #29 - Optimistic updates for better UX
 * Creates item in cache immediately, rolls back on error
 *
 * Mutates server state to create a new item (note, bookmark, etc.).
 * Automatically invalidates canvas item list queries on success.
 *
 * @returns TanStack Query mutation result
 *
 * @example
 * ```typescript
 * function AddNoteButton({ canvasId }: { canvasId: string }) {
 *   const createItem = useCreateCanvasItem();
 *
 *   const handleClick = async () => {
 *     await createItem.mutateAsync({
 *       canvasId,
 *       type: 'note',
 *       positionX: 100,
 *       positionY: 100,
 *       width: 300,
 *       height: 200,
 *       content: { text: '', backgroundColor: '#FFFACD' }
 *     });
 *   };
 *
 *   return <button onClick={handleClick}>Add Note</button>;
 * }
 * ```
 */
export function useCreateCanvasItem() {
  const queryClient = useQueryClient();
  const documentSession = useCanvasDocument();

  return useMutation({
    networkMode: itemWriteNetworkMode(documentSession),
    mutationFn: async (input: CreateCanvasItemInput): Promise<CanvasItem> => {
      if (writeRoutes.get(input) === "document" && documentSession) {
        const state = documentSession.createItem(input);
        return documentItem(input.canvasId, state, undefined);
      }
      return api.createItem(input);
    },
    onMutate: async (newItem) => {
      if (
        chooseWriteRoute(newItem, documentSession, {
          canvasId: newItem.canvasId,
        }) === "document"
      ) {
        // The document renders the item at once; the committed event of the
        // stored row brings it into these caches.
        return { canvasId: newItem.canvasId, route: "document" as const };
      }

      // Scope cancellation to this canvas's list queries
      await queryClient.cancelQueries({
        queryKey: canvasItemKeys.list(newItem.canvasId),
      });

      const tempId = `temp-${nanoid(10)}`;

      // Optimistically update cache with temporary item
      const optimisticItem = {
        ...newItem,
        id: tempId,
        version: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        deletedAt: null,
      };

      queryClient.setQueriesData(
        { queryKey: canvasItemKeys.list(newItem.canvasId) },
        (old: { items?: CanvasItem[] } | undefined) => {
          // Paged or unloaded caches keep their shape; they refetch below.
          if (!old?.items) return old;
          return {
            ...old,
            items: [...old.items, optimisticItem as unknown as CanvasItem],
          };
        },
      );

      return { tempId, canvasId: newItem.canvasId, route: "http" as const };
    },
    onSuccess: (newItem, _variables, context) => {
      if (context?.route === "document") return;
      // Replace temporary item with real server item in place
      queryClient.setQueriesData(
        {
          queryKey: canvasItemKeys.list(context?.canvasId || newItem.canvasId),
        },
        (old: { items?: CanvasItem[] } | undefined) => {
          if (!old?.items) return old;
          return {
            ...old,
            items: old.items.map((item) =>
              item.id === context?.tempId ? newItem : item,
            ),
          };
        },
      );
      queryClient.invalidateQueries({
        queryKey: canvasItemKeys.list(newItem.canvasId),
      });
      queryClient.invalidateQueries({
        queryKey: canvasIndexKeys.all(newItem.canvasId),
      });
    },
    onError: (_err, newItem, context) => {
      // Targeted rollback: remove only the temporary item
      if (context?.tempId) {
        queryClient.setQueriesData(
          { queryKey: canvasItemKeys.list(context.canvasId) },
          (old: { items?: CanvasItem[] } | undefined) => {
            if (!old?.items) return old;
            return {
              ...old,
              items: old.items.filter((item) => item.id !== context.tempId),
            };
          },
        );
      }
    },
  });
}

/**
 * Update an existing canvas item
 *
 * OPTIMIZED: Issue #29 - Optimistic updates for better UX
 * Updates item in cache immediately, rolls back on error
 *
 * Mutates server state to update item properties (position, size, content).
 * Implements optimistic concurrency control with version numbers (ADR-0009).
 * Automatically handles version mismatches by refetching data.
 *
 * @returns TanStack Query mutation result
 */
export function useUpdateCanvasItem() {
  const queryClient = useQueryClient();
  const documentSession = useCanvasDocument();

  return useMutation({
    networkMode: itemWriteNetworkMode(documentSession),
    mutationFn: async (variables: {
      itemId: string;
      data: UpdateCanvasItemInput;
    }): Promise<CanvasItem> => {
      const { itemId, data } = variables;
      if (writeRoutes.get(variables) === "document" && documentSession) {
        // The document merges concurrent edits; versions guard HTTP writes.
        const { version: _version, ...changes } = data;
        const state = documentSession.updateItem(itemId, changes);
        return documentItem(
          documentSession.canvasId,
          state,
          findCachedItem(queryClient, itemId),
        );
      }
      return api.updateItem(itemId, data);
    },
    onMutate: async (variables) => {
      const { itemId, data } = variables;
      const route = chooseWriteRoute(variables, documentSession, { itemId });
      // Find previous item snapshot specifically for this item
      const previousItem =
        queryClient.getQueryData<CanvasItem>(canvasItemKeys.detail(itemId)) ||
        queryClient
          .getQueriesData<{ items?: CanvasItem[] }>({
            queryKey: canvasItemKeys.lists(),
          })
          .flatMap(([_, d]) => d?.items || [])
          .find((item) => item.id === itemId);

      if (previousItem) {
        queryClient.setQueryData(
          canvasItemKeys.detail(itemId),
          (old: CanvasItem | undefined) => {
            if (!old) return old;
            const { version: _version, ...changes } = data;
            return {
              ...old,
              ...changes,
              updatedAt: new Date(),
            };
          },
        );

        queryClient.setQueriesData(
          { queryKey: canvasItemKeys.lists() },
          (old: { items?: CanvasItem[] } | undefined) => {
            if (!old?.items) return old;
            return {
              ...old,
              items: old.items.map((item) => {
                if (item.id !== itemId) return item;
                // The caller's version is the precondition it sent; the
                // cached version moves only when the server returns one.
                const { version: _version, ...changes } = data;
                return {
                  ...item,
                  ...changes,
                  updatedAt: new Date(),
                } as CanvasItem;
              }),
            };
          },
        );
      }

      return { previousItem, itemId, route };
    },
    onSuccess: (updatedItem, _variables, context) => {
      queryClient.setQueryData(
        canvasItemKeys.detail(updatedItem.id),
        updatedItem,
      );
      const replace = (items: CanvasItem[]) =>
        items.map((item) => (item.id === updatedItem.id ? updatedItem : item));
      queryClient.setQueriesData(
        { queryKey: canvasItemKeys.list(updatedItem.canvasId) },
        (
          old:
            | { items?: CanvasItem[]; pages?: undefined }
            | { items?: undefined; pages?: Array<{ items: CanvasItem[] }> }
            | undefined,
        ) => {
          if (old?.items) return { ...old, items: replace(old.items) };
          if (Array.isArray(old?.pages)) {
            return {
              ...old,
              pages: old.pages.map((page) => ({
                ...page,
                items: replace(page.items),
              })),
            };
          }
          return old;
        },
      );
      // A document write is not stored yet; the board refreshes the index
      // once the sync server has acknowledged it.
      if (context?.route === "document") return;
      queryClient.invalidateQueries({
        queryKey: canvasIndexKeys.all(updatedItem.canvasId),
      });
    },
    onError: (error: Error, _variables, context) => {
      // Targeted rollback: restore only the affected item
      if (context?.previousItem) {
        queryClient.setQueryData(
          canvasItemKeys.detail(context.itemId),
          context.previousItem,
        );
        queryClient.setQueriesData(
          { queryKey: canvasItemKeys.lists() },
          (old: { items?: CanvasItem[] } | undefined) => {
            if (!old?.items) return old;
            return {
              ...old,
              items: old.items.map((item) =>
                item.id === context.itemId
                  ? (context.previousItem as CanvasItem)
                  : item,
              ),
            };
          },
        );
      }

      if (isVersionConflict(error)) {
        queryClient.invalidateQueries({
          queryKey: canvasItemKeys.all,
        });
      }
    },
  });
}

/**
 * Delete a canvas item
 *
 * OPTIMIZED: Issue #29 - Optimistic updates for better UX
 * Removes item from cache immediately, rolls back on error
 *
 * Mutates server state to permanently delete an item.
 * Requires version number for optimistic concurrency control.
 * Automatically invalidates all item queries on success.
 *
 * @returns TanStack Query mutation result
 */
export function useDeleteCanvasItem() {
  const queryClient = useQueryClient();
  const documentSession = useCanvasDocument();

  return useMutation({
    networkMode: itemWriteNetworkMode(documentSession),
    mutationFn: async (variables: {
      itemId: string;
      version: number;
      canvasId?: string;
    }) => {
      if (writeRoutes.get(variables) === "document" && documentSession) {
        documentSession.deleteItem(variables.itemId);
        return { success: true };
      }
      return api.deleteItem(variables.itemId, { version: variables.version });
    },
    onMutate: async (variables) => {
      const { itemId, canvasId } = variables;
      const route = chooseWriteRoute(variables, documentSession, { itemId });
      const deletedItem =
        queryClient.getQueryData<CanvasItem>(canvasItemKeys.detail(itemId)) ||
        queryClient
          .getQueriesData<{ items?: CanvasItem[] }>({
            queryKey: canvasItemKeys.lists(),
          })
          .flatMap(([_, d]) => d?.items || [])
          .find((item) => item.id === itemId);

      queryClient.setQueriesData(
        { queryKey: canvasItemKeys.lists() },
        (old: { items?: CanvasItem[] } | undefined) => {
          if (!old?.items) return old;
          return {
            ...old,
            items: old.items.filter((item) => item.id !== itemId),
          };
        },
      );

      queryClient.removeQueries({
        queryKey: canvasItemKeys.detail(itemId),
      });

      return {
        deletedItem,
        itemId,
        canvasId: canvasId || deletedItem?.canvasId,
        route,
      };
    },
    onError: (_err, _variables, context) => {
      // One place for every delete path (button, keyboard, menu, bulk)
      toast.error("Failed to delete item. It has been restored.");
      // Targeted rollback: re-insert the deleted item back into list caches
      if (context?.deletedItem) {
        queryClient.setQueryData(
          canvasItemKeys.detail(context.itemId),
          context.deletedItem,
        );
        const deletedItem = context.deletedItem;
        for (const [queryKey, old] of queryClient.getQueriesData<{
          items?: CanvasItem[];
        }>({ queryKey: canvasItemKeys.lists() })) {
          if (!old?.items) continue;
          if (old.items.some((item) => item.id === deletedItem.id)) continue;
          const accepts = listAcceptsItem(queryKey, deletedItem);
          if (accepts === "unknown") {
            void queryClient.invalidateQueries({ queryKey, exact: true });
          } else if (accepts) {
            queryClient.setQueryData(queryKey, {
              ...old,
              items: [...old.items, deletedItem],
            });
          }
        }
      }
    },
    onSuccess: (_result, _variables, context) => {
      // A document deletion is not stored yet: refetching now could bring
      // the row back. Its committed event updates these caches instead.
      if (context?.route === "document") return;
      queryClient.invalidateQueries({
        queryKey: canvasItemKeys.lists(),
      });
      const canvasId = context?.canvasId || context?.deletedItem?.canvasId;
      if (canvasId) {
        queryClient.invalidateQueries({
          queryKey: canvasIndexKeys.all(canvasId),
        });
      }
    },
  });
}
