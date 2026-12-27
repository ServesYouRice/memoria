import {
  useState,
  useMemo,
  useCallback,
  useEffect,
  useRef,
  useDeferredValue,
} from "react";
import { useCanvasItems } from "@/lib/hooks/use-canvas-items";
import {
  useCanvasVersions,
  useCanvasVersion,
  type CanvasVersionSnapshot,
} from "@/lib/hooks/use-canvas-versions";
import { useCanvas, useUpdateCanvas } from "@/lib/hooks/use-canvases";
import { type CanvasItem } from "@/types/canvas";
import { canvasItemMatchesSearch } from "@/features/canvas/search";
import {
  useCanvasGeometry,
  useCanvasIndexSummary,
  useCanvasSearch,
} from "@/lib/hooks/use-canvas-index";
import {
  calculateViewportWindow,
  readCanvasViewport,
  writeCanvasViewport,
} from "@/features/canvas/viewport-budget";
import {
  rendersFromDocument,
  useCanvasDocument,
  useCanvasDocumentSnapshot,
} from "@/lib/hooks/use-canvas-document";
import {
  createDocumentItemCache,
  overlayDocumentItems,
} from "@/lib/collaboration/sync/canvas-view";

interface PersistedViewport {
  zoom: number;
  x: number;
  y: number;
}

const VIEWPORT_EPSILON = 1e-6;

function sameViewport(a: PersistedViewport, b: PersistedViewport) {
  return (
    Math.abs(a.zoom - b.zoom) < VIEWPORT_EPSILON &&
    Math.abs(a.x - b.x) < VIEWPORT_EPSILON &&
    Math.abs(a.y - b.y) < VIEWPORT_EPSILON
  );
}

interface UseCanvasDataProps {
  canvasId: string;
  viewportSize: { width: number; height: number };
}

function hydrateSnapshotItems(
  canvasId: string,
  snapshot: CanvasVersionSnapshot | null | undefined,
  liveItems: CanvasItem[],
): CanvasItem[] {
  const snapshotItems = Array.isArray(snapshot?.items) ? snapshot.items : [];
  const liveItemsById = new Map(
    liveItems.map((item) => [item.id, item] as const),
  );

  return snapshotItems.map((item, index) => {
    const liveItem = item.id ? liveItemsById.get(item.id) : undefined;
    const createdAt = liveItem?.createdAt ?? new Date(0);
    const updatedAt = liveItem?.updatedAt ?? createdAt;

    return {
      id: item.id ?? `snapshot-${index}`,
      canvasId: liveItem?.canvasId ?? canvasId,
      type: item.type,
      positionX: item.positionX,
      positionY: item.positionY,
      width: item.width,
      height: item.height,
      zIndex: item.zIndex,
      content: item.content as CanvasItem["content"],
      tags: item.tags ?? [],
      version: item.version ?? liveItem?.version ?? 1,
      deletedAt: null,
      createdById: item.createdById ?? liveItem?.createdById ?? "",
      updatedById: item.updatedById ?? liveItem?.updatedById ?? null,
      deletedById: null,
      createdAt,
      updatedAt,
    };
  });
}

// Re-exported for existing importers; the rule lives with the board helper.
export { resolveTimeMachineCapabilities } from "./time-machine-capabilities";

export function useCanvasData({ canvasId, viewportSize }: UseCanvasDataProps) {
  const viewportInitializedRef = useRef(false);
  // The viewport the server holds (loaded, or last saved): an unchanged
  // viewport is not sent again.
  const savedViewportRef = useRef<PersistedViewport | null>(null);
  // Local UI State
  const [canvasName, setCanvasName] = useState("Untitled Canvas");
  const [zoom, setZoom] = useState(1);
  const [position, setPosition] = useState({ x: 0, y: 0 });
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedTags, setSelectedTags] = useState<string[]>([]);
  const [canvasLoadError, setCanvasLoadError] = useState<string | null>(null);

  // Time Machine State
  const [isTimeMachineActive, setTimeMachineActive] = useState(false);
  const [timeMachineIndex, setTimeMachineIndex] = useState(0);

  const { x: positionX, y: positionY } = position;
  const { width: viewportWidth, height: viewportHeight } = viewportSize;
  const viewport = useMemo(() => {
    return calculateViewportWindow({
      zoom,
      position: { x: positionX, y: positionY },
      size: { width: viewportWidth, height: viewportHeight },
      tags: selectedTags,
    });
  }, [positionX, positionY, selectedTags, viewportHeight, viewportWidth, zoom]);

  // React Query. Full item payloads follow the padded, tile-stable viewport;
  // the small geometry index remains available for whole-canvas navigation.
  // IMP-103: the items query reads a deferred viewport, so loading a new
  // tile keeps the board on screen instead of suspending it to a skeleton.
  const itemsViewport = useDeferredValue(viewport);
  const {
    data: canvas,
    error: canvasError,
    refetch: refetchCanvas,
  } = useCanvas(canvasId);
  const {
    data,
    error: itemsError,
    refetch: refetchItems,
  } = useCanvasItems(canvasId, undefined, itemsViewport);
  // IMP-042: once the collaborative document has synced, it decides which
  // items exist and how they look; the HTTP page supplies row metadata.
  const documentSession = useCanvasDocument();
  const documentSnapshot = useCanvasDocumentSnapshot(documentSession);
  const showDocument =
    rendersFromDocument(documentSnapshot) &&
    documentSession?.canvasId === canvasId;
  const [documentItemCache] = useState(createDocumentItemCache);
  // IMP-045: keep the name with the device copy, so the canvas can open
  // offline with its name.
  const loadedCanvasName = canvas?.name;
  useEffect(() => {
    if (loadedCanvasName && documentSession?.canvasId === canvasId)
      documentSession.rememberCanvasName(loadedCanvasName);
  }, [canvasId, documentSession, loadedCanvasName]);
  const allItems = useMemo(
    () =>
      showDocument
        ? overlayDocumentItems({
            canvasId,
            entries: documentSnapshot.items,
            queried: data?.items ?? [],
            window: viewport,
            cache: documentItemCache,
          })
        : (data?.items ?? []),
    [
      canvasId,
      data?.items,
      documentItemCache,
      documentSnapshot.items,
      showDocument,
      viewport,
    ],
  );
  const { data: geometryData, refetch: refetchGeometry } =
    useCanvasGeometry(canvasId);
  const { data: summaryData, refetch: refetchSummary } =
    useCanvasIndexSummary(canvasId);
  const deferredSearchQuery = useDeferredValue(searchQuery);
  const searchQueryResult = useCanvasSearch(canvasId, deferredSearchQuery);

  const { data: versionsData } = useCanvasVersions(canvasId);
  const versions = useMemo(
    () => versionsData?.versions ?? [],
    [versionsData?.versions],
  );
  const selectedVersionId = versions[timeMachineIndex]?.id;
  const { data: selectedVersion } = useCanvasVersion(
    canvasId,
    selectedVersionId,
    isTimeMachineActive,
  );
  const { mutateAsync: updateCanvas } = useUpdateCanvas();

  useEffect(() => {
    viewportInitializedRef.current = false;
    savedViewportRef.current = null;
    setZoom(1);
    setPosition({ x: 0, y: 0 });
    setSearchQuery("");
    setSelectedTags([]);
  }, [canvasId]);

  useEffect(() => {
    if (!canvas) {
      return;
    }

    setCanvasLoadError(null);
    setCanvasName(canvas.name);
    if (!viewportInitializedRef.current) {
      const stored = {
        zoom: canvas.zoomLevel || 1,
        x: canvas.panX || 0,
        y: canvas.panY || 0,
      };
      savedViewportRef.current = stored;
      const viewport = readCanvasViewport(
        window.localStorage,
        canvasId,
        stored,
      );
      setZoom(viewport.zoom);
      setPosition({ x: viewport.x, y: viewport.y });
      viewportInitializedRef.current = true;
    }
  }, [canvas, canvasId]);

  useEffect(() => {
    if (!viewportInitializedRef.current) return;
    let idleId: number | undefined;
    const persist = () => {
      writeCanvasViewport(window.localStorage, canvasId, {
        zoom,
        x: position.x,
        y: position.y,
      });
      const next = { zoom, x: position.x, y: position.y };
      const saved = savedViewportRef.current;
      if (
        canvas?.accessLevel === "OWNER" &&
        !(saved && sameViewport(saved, next))
      ) {
        savedViewportRef.current = next;
        updateCanvas({
          canvasId,
          data: {
            defaultViewport: {
              zoomLevel: zoom,
              panX: position.x,
              panY: position.y,
            },
          },
        }).catch((error) => {
          // Not saved: let the next settle try again.
          if (savedViewportRef.current === next) {
            savedViewportRef.current = saved;
          }
          setCanvasLoadError(
            error instanceof Error
              ? error.message
              : "Failed to save canvas viewport",
          );
        });
      }
    };
    const timeoutId = window.setTimeout(() => {
      if ("requestIdleCallback" in window) {
        idleId = window.requestIdleCallback(persist, { timeout: 1_000 });
      } else {
        persist();
      }
    }, 750);

    return () => {
      window.clearTimeout(timeoutId);
      if (idleId !== undefined && "cancelIdleCallback" in window) {
        window.cancelIdleCallback(idleId);
      }
    };
  }, [
    canvas?.accessLevel,
    canvasId,
    position.x,
    position.y,
    updateCanvas,
    zoom,
  ]);

  useEffect(() => {
    if (!canvasError) {
      return;
    }

    setCanvasLoadError(
      canvasError instanceof Error
        ? canvasError.message
        : "Failed to load canvas",
    );
  }, [canvasError]);

  useEffect(() => {
    if (!itemsError) return;
    setCanvasLoadError(
      itemsError instanceof Error
        ? itemsError.message
        : "Failed to load canvas items",
    );
  }, [itemsError]);

  // Update canvas name
  const updateCanvasName = async (name: string) => {
    const previousName = canvasName;
    setCanvasName(name);
    try {
      await updateCanvas({
        canvasId,
        data: { name },
      });
    } catch (err) {
      setCanvasName(previousName);
      setCanvasLoadError(
        err instanceof Error ? err.message : "Failed to update canvas name",
      );
    }
  };

  // Calculate displayed items (Time Machine logic)
  const displayedItems = useMemo(() => {
    const snapshot = selectedVersion?.snapshot;
    if (isTimeMachineActive && snapshot) {
      return hydrateSnapshotItems(canvasId, snapshot, allItems);
    }
    return allItems;
  }, [allItems, canvasId, isTimeMachineActive, selectedVersion?.snapshot]);

  const { allTags, tagCounts } = useMemo(() => {
    const tags = summaryData?.tags ?? [];
    return {
      allTags: tags.map((entry) => entry.value).sort(),
      tagCounts: Object.fromEntries(
        tags.map((entry) => [entry.value, entry.count]),
      ),
    };
  }, [summaryData?.tags]);

  // Tag filters intentionally narrow the working set. Text search does not:
  // every item stays mounted so frames, arrows, and nearby content continue to
  // communicate structure rather than appearing to have been deleted.
  const filteredItems = useMemo(() => {
    let filtered = displayedItems;
    if (selectedTags.length > 0) {
      filtered = filtered.filter((item) => {
        if (!item.tags || !Array.isArray(item.tags)) return false;
        return selectedTags.every((tag) => item.tags.includes(tag));
      });
    }
    return filtered;
  }, [displayedItems, selectedTags]);

  const searchMatchIds = useMemo(() => {
    if (deferredSearchQuery.trim()) {
      return new Set(searchQueryResult.data?.itemIds ?? []);
    }
    return new Set(
      filteredItems
        .filter((item) => canvasItemMatchesSearch(item, deferredSearchQuery))
        .map((item) => item.id),
    );
  }, [deferredSearchQuery, filteredItems, searchQueryResult.data?.itemIds]);

  // IMP-045: until the canvas metadata arrives (offline it never does), a
  // rendered document shows the name kept with its device copy and the
  // scope the sync server last granted. Owner-only actions stay hidden until
  // the HTTP API answers; the sync server still checks every change.
  const offlineCopy = showDocument && !canvas;

  return {
    // State
    canvasName:
      offlineCopy && documentSnapshot.canvasName
        ? documentSnapshot.canvasName
        : canvasName,
    zoom,
    setZoom,
    position,
    setPosition,
    searchQuery,
    setSearchQuery,
    selectedTags,
    setSelectedTags,
    // A canvas opened from its device copy without a network expects the
    // HTTP API to fail; the header already says it is offline.
    canvasLoadError:
      offlineCopy && documentSnapshot.restored ? null : canvasLoadError,
    clearCanvasLoadError: useCallback(() => setCanvasLoadError(null), []),
    isTimeMachineActive,
    setTimeMachineActive,
    timeMachineIndex,
    setTimeMachineIndex,

    // Data
    items: filteredItems,
    searchMatchIds,
    allItems,
    versions,
    allTags,
    tagCounts,
    geometry: geometryData?.items ?? [],
    canvasBounds: summaryData?.bounds ?? null,
    totalItemCount: summaryData?.count ?? data?.total ?? allItems.length,
    // IMP-141: a source of the count has answered; before that the count
    // reads 0 on every canvas.
    itemCountLoaded: summaryData !== undefined || data !== undefined,
    canvasRevision: summaryData?.revision ?? "0",
    canvasIsPublic: canvas?.isPublic ?? false,
    canvasAccess: canvas?.access ?? null,
    accessLevel:
      canvas?.accessLevel ||
      (offlineCopy && documentSnapshot.writable ? "EDIT" : "VIEW"),

    // Actions
    updateCanvasName,
    // Retry refetches both canvas metadata and items — either can be the
    // source of the load error surfaced in the UI.
    refreshMetadata: useCallback(async () => {
      await Promise.all([
        refetchCanvas(),
        refetchItems(),
        refetchGeometry(),
        refetchSummary(),
      ]);
    }, [refetchCanvas, refetchGeometry, refetchItems, refetchSummary]),
  };
}
