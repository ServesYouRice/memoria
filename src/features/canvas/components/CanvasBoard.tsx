"use client";

import React, {
  useState,
  useRef,
  useEffect,
  useCallback,
  useLayoutEffect,
} from "react";
import { Stage } from "react-konva";
import { useShallow } from "zustand/react/shallow";
import { useCanvasStore } from "@/stores/canvasStore";
import { Alert, Box, Button, Paper, Typography, alpha } from "@mui/material";
import { useSession } from "@/lib/auth-client";
import { useSearchParams } from "next/navigation";
import {
  useDeleteCanvasItem,
  createOnServer,
  useCreateCanvasItem,
  useUpdateCanvasItem,
  canvasItemKeys,
  mergeCommittedCanvasItemEvents,
  getCanvasEventSeed,
  type CommittedCanvasItemEvent,
} from "@/lib/hooks/use-canvas-items";
import { useQueryClient } from "@tanstack/react-query";
import { useSelectionBox } from "@/lib/hooks/use-selection-box";
import { canvasKeys, useUpdateCanvasThumbnail } from "@/lib/hooks/use-canvases";
import { canvasIndexKeys } from "@/lib/hooks/use-canvas-index";
import {
  CanvasDocumentContext,
  rendersFromDocument,
  useCanvasDocument,
  useCanvasDocumentSnapshot,
} from "@/lib/hooks/use-canvas-document";
import { useCanvasDocumentSession } from "@/features/canvas/hooks/use-canvas-document-session";
import {
  documentSaveStatus as documentSaveStatusOf,
  documentSyncProblem,
} from "@/features/canvas/save-status";
import { holdLoginRedirect } from "@/lib/api/fetch-client";
import { useCollaboration } from "@/lib/hooks/use-collaboration";
import { useVirtualItems } from "@/lib/hooks/use-virtual-items";
import { useRestoreVersion } from "@/lib/hooks/use-canvas-versions";
import {
  isVersionHistoryFull,
  movedCardsNotice,
} from "@/lib/versions/restore-error";
import { useCanvasData } from "@/features/canvas/hooks/use-canvas-data";
import { useCanvasInteraction } from "@/features/canvas/hooks/use-canvas-interaction";
import { useCanvasKeyboard } from "@/features/canvas/hooks/use-canvas-keyboard";
import { useItemGeometry } from "@/features/canvas/hooks/use-item-geometry";

import { TimeMachineControl } from "@/features/canvas/components/TimeMachineControl";
import { CanvasDialogs } from "@/features/canvas/components/CanvasDialogs";
import {
  AutopilotTooLargeError,
  prepareAutopilot,
  type AutopilotAction,
  type AutopilotItem,
} from "@/lib/ai/autopilot-service";
import { useObservedStageSize } from "@/features/canvas/components/use-observed-stage-size";
import { viewportCenterWorld } from "@/features/canvas/components/viewport-center";
import { openPdf } from "@/features/canvas/components/PdfItem";
import {
  looksLikePdf,
  pdfCardInput,
  uploadPdf,
} from "@/features/canvas/hooks/use-pdf-upload";
import {
  PROXIED_IMAGE_MAX_BYTES,
  uploadFileDirect,
} from "@/lib/uploads/direct-upload-client";
import { ALLOWED_IMAGE_MIME_TYPES } from "@/lib/uploads/file-types";
import { fetchedFields } from "@/lib/bookmarks/fetched-fields";
import { MAX_NOTE_TEXT_LENGTH } from "@/lib/constants";
import { EMPTY_VERSIONED_NOTE_CONTENT } from "@/components/RichTextEditor";
import {
  normalizeNoteContent,
  type VersionedNoteContent,
} from "@/lib/rich-text/note-format";
import {
  clampZoom,
  computePanReleaseVelocity,
  isDiscreteWheelEvent,
  type PanVelocitySample,
} from "@/features/canvas/lib/canvas-motion";
import { TableCellDialog } from "@/features/canvas/components/TableCellDialog";
import {
  createTable,
  tableHeight,
  tableWidth,
} from "@/lib/tables/table-content";
import { resolveBoardCapabilities } from "@/features/canvas/hooks/time-machine-capabilities";
import { SortIntoPilesDialog } from "./SortIntoPilesDialog";
import { UploadNoteOffer } from "./UploadNoteOffer";
import { HomeBoardSuggestions, isInboxBoardName } from "./HomeBoardSuggestions";

import { useGesture } from "@use-gesture/react";
import type Konva from "konva";
import { itemUploadId } from "@/lib/uploads/item-upload";
import { toast } from "sonner";
import { isPollChangedMessage } from "@/lib/polls/shared";
import { pollKeys } from "@/features/canvas/hooks/use-poll-results";
import {
  fetchPlacementsElsewhere,
  placementKeys,
  useCanvasPlacements,
  useMovePlacement,
  useRemovePlacement,
} from "@/features/canvas/hooks/use-placements";
import { isPlacementChangedMessage } from "@/lib/placements/shared";
import type { PlacedItem } from "@/lib/placements/shared";
import { PlacementLayer } from "@/features/canvas/components/PlacementLayer";
import { PlacementMenu } from "@/features/canvas/components/PlacementMenu";
import {
  BoardExportCaptureContext,
  type BoardExportCapture,
  fetchAllCanvasItems,
  preloadItemImages,
} from "@/lib/export/export-utils";

import type {
  ArrowContent,
  CanvasAccessLevel,
  CanvasItem,
  ItemGeometryCommit,
} from "@/types/canvas";
import type { UpdateCanvasItemInput } from "@/lib/validation/canvas-item";
import {
  ItemType,
  isNoteContent,
  isPdfContent,
  resolveCanvasCapabilities,
} from "@/types/canvas";

// Components
import { CanvasItemLayer } from "@/features/canvas/components/CanvasItemLayer";
import { CanvasAccessiblePanel } from "@/features/canvas/components/CanvasAccessiblePanel";
import type { ContextMenuPosition } from "@/features/canvas/components/CanvasContextMenu";
import { DrawingToolbar } from "@/features/canvas/components/DrawingToolbar";
import { CanvasHeader } from "@/features/canvas/components/CanvasHeader";
import {
  DotOverlay,
  GridOverlay,
} from "@/features/canvas/components/GridOverlay";
import { DrawingPreview } from "@/features/canvas/components/DrawingPreview";
import { CursorChat } from "@/features/canvas/components/CursorChat";
import { ReactionSelector } from "@/features/canvas/components/ReactionSelector";
import { RemoteCursorChat } from "@/features/canvas/components/RemoteCursorChat";
import { RemoteCursor } from "@/features/canvas/components/RemoteCursor";
import { RemoteReaction } from "@/features/canvas/components/RemoteReaction";
import { AlignmentToolbar } from "@/features/canvas/components/AlignmentToolbar";
import { CanvasAddBar } from "@/features/canvas/components/CanvasAddBar";
import { CanvasSelectionToolbar } from "@/features/canvas/components/CanvasSelectionToolbar";
import { CanvasViewControls } from "@/features/canvas/components/CanvasViewControls";
import { useCameraTween } from "@/features/canvas/hooks/use-camera-tween";
import type { NoteColorName } from "@/lib/note-colors";
import { CanvasOrganisedList } from "@/features/canvas/components/CanvasOrganisedList";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import {
  isArCanvasEnabled,
  isLaunchCapabilityEnabled,
} from "@/lib/product-surfaces";
import { isVersionConflict } from "@/lib/api/fetch-client";
import { stageDragPosition } from "@/features/canvas/lib/stage-drag";
import { appColor, appColorTokens, motion } from "@/lib/theme";
import { useThemeMode } from "@/lib/theme-context";
import { CANVAS_PALETTE } from "@/features/canvas/lib/canvas-palette";
import { thumbnailDataUrl } from "@/features/canvas/lib/thumbnail";
import {
  isLinkArrow,
  moveArrowEnd,
} from "@/features/canvas/lib/arrow-attachment";
import { ArrowLabelDialog } from "@/features/canvas/components/ArrowLabelDialog";
import { LinkedItemsPanel } from "@/features/canvas/components/LinkedItemsPanel";
import {
  CanvasEmptyHint,
  showsCanvasEmptyHint,
} from "@/features/canvas/components/CanvasEmptyHint";
import { NoteInlineEditor } from "@/features/canvas/components/NoteInlineEditor";
import {
  liveEditingAvailable,
  liveNoteFragment,
} from "@/features/canvas/lib/live-note";
import {
  NEW_NOTE_SIZE,
  newNotePosition,
  useAddNote,
} from "@/features/canvas/hooks/use-add-note";
import {
  editsNoteInPlace,
  noteScreenRect,
} from "@/features/canvas/lib/note-screen-rect";

interface CanvasBoardProps {
  canvasId: string;
}

interface RemoteChatMessage {
  id: string;
  userId: string;
  content: string;
  x: number;
  y: number;
  userName: string;
  userColor: string;
}

interface RemoteReactionMessage {
  id: string;
  userId: string;
  emoji: string;
  x: number;
  y: number;
  userName: string;
}

/**
 * Runs a confirm-dialog action and reports a failure as an error toast.
 * Resolves true when the action succeeded; never rejects.
 */
export async function runConfirmAction(
  action: () => Promise<void>,
  failureMessage: string,
): Promise<boolean> {
  try {
    await action();
    return true;
  } catch {
    toast.error(failureMessage);
    return false;
  }
}

/** Pan distance, in screen pixels, before the drawn item set is recomputed. */
const VIEWPORT_STEP_PX = 256;

const ACCEPTED_DROP_IMAGE_MIME_TYPES = new Set<string>(
  ALLOWED_IMAGE_MIME_TYPES,
);
const ACCEPTED_DROP_IMAGE_EXTENSIONS = /\.(png|jpe?g|webp|gif)$/i;
const IMAGE_CARD_MAX_SIZE = 400;

/** Matches PNG, JPEG, WebP, and GIF files for canvas drag-and-drop. */
export function looksLikeSupportedImage(file: {
  name: string;
  type: string;
}): boolean {
  const mime = file.type.split(";")[0]?.trim().toLowerCase();
  if (mime) return ACCEPTED_DROP_IMAGE_MIME_TYPES.has(mime);
  return ACCEPTED_DROP_IMAGE_EXTENSIONS.test(file.name);
}

/** Returns a normalized http(s) URL if clipboard text is a single URL, else null. */
export function parseClipboardHttpUrl(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.toString();
    }
  } catch {
    return null;
  }
  return null;
}

/** Builds normalized VersionedNoteContent from plain clipboard text. */
export function plainTextToNoteContent(text: string): VersionedNoteContent {
  const bounded = text.trim().slice(0, MAX_NOTE_TEXT_LENGTH);
  const paragraphs = bounded
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean)
    .map((paragraph) => {
      const inline: Array<Record<string, unknown>> = [];
      paragraph.split("\n").forEach((line, index) => {
        if (index > 0) inline.push({ type: "hardBreak" });
        if (line) inline.push({ type: "text", text: line });
      });
      return { type: "paragraph", content: inline };
    });
  return normalizeNoteContent({
    formatVersion: 1,
    document: { type: "doc", content: paragraphs },
  });
}

/** Computes display dimensions for a dropped/pasted image (max 400px, preserving aspect). */
export function computeImageCanvasSize(dimensions: {
  width?: number;
  height?: number;
}): { width: number; height: number } {
  let width = dimensions.width || IMAGE_CARD_MAX_SIZE;
  let height = dimensions.height || IMAGE_CARD_MAX_SIZE;
  if (width > IMAGE_CARD_MAX_SIZE || height > IMAGE_CARD_MAX_SIZE) {
    const ratio = Math.min(
      IMAGE_CARD_MAX_SIZE / width,
      IMAGE_CARD_MAX_SIZE / height,
    );
    width = Math.max(40, Math.floor(width * ratio));
    height = Math.max(40, Math.floor(height * ratio));
  }
  return { width, height };
}

async function measureImageDimensions(
  url: string,
): Promise<{ width?: number; height?: number }> {
  if (typeof globalThis.Image !== "function") return {};
  return new Promise((resolve) => {
    const img = new globalThis.Image();
    img.onload = () =>
      resolve({
        width: img.naturalWidth || undefined,
        height: img.naturalHeight || undefined,
      });
    img.onerror = () => resolve({});
    img.src = url;
  });
}

/**
 * IMP-042: the board opens the canvas's collaborative document and edits it
 * live while it is available; item writes fall back to the HTTP API
 * otherwise (see `lib/collaboration/sync/client-session`).
 */

export function CanvasBoard({ canvasId }: CanvasBoardProps) {
  const documentSession = useCanvasDocumentSession(canvasId);
  const exportCaptureRef = useRef<BoardExportCapture | null>(null);
  return (
    <CanvasDocumentContext.Provider value={documentSession}>
      <BoardExportCaptureContext.Provider value={exportCaptureRef}>
        <CanvasBoardContent canvasId={canvasId} />
      </BoardExportCaptureContext.Provider>
    </CanvasDocumentContext.Provider>
  );
}

// Never mutated: the export render shows nothing selected.
const NO_SELECTION = new Set<string>();

function CanvasBoardContent({ canvasId }: CanvasBoardProps) {
  // Refs
  const stageRef = useRef<Konva.Stage>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const queryClient = useQueryClient();
  const searchParams = useSearchParams();
  const focusedItemRef = useRef<string | null>(null);
  const lastThumbnailRevisionRef = useRef<string | null>(null);
  // Konva needs a real colour; the mode comes from the theme context.
  const themeMode = useThemeMode().mode;
  const gridStroke = appColorTokens[themeMode].canvasGrid;
  const { ref: stageContainerRef, size: stageSize } = useObservedStageSize();

  // Data Hook (Single source of truth for display)
  const {
    items,
    searchMatchIds,
    allItems,
    versions,
    allTags,
    tagCounts,
    geometry,
    canvasBounds,
    totalItemCount,
    itemCountLoaded,
    canvasRevision,
    canvasName,
    zoom,
    setZoom,
    position,
    setPosition,
    searchQuery,
    setSearchQuery,
    selectedTags,
    setSelectedTags,
    canvasLoadError,
    clearCanvasLoadError,
    isTimeMachineActive,
    setTimeMachineActive,
    timeMachineIndex,
    setTimeMachineIndex,
    updateCanvasName,
    refreshMetadata,
    accessLevel,
    canvasIsPublic,
    canvasAccess,
  } = useCanvasData({ canvasId, viewportSize: stageSize });
  // IMP-042: the collaborative document's save and access state.
  const documentSession = useCanvasDocument();
  const documentState = useCanvasDocumentSnapshot(documentSession);
  // Signed out, nothing can be stored: the canvas stays readable, and the
  // header asks to sign in again.
  const signedOut = Boolean(documentState.signedOut);
  // IMP-008: one capability contract, derived once and passed down. Every
  // surface reads these flags instead of re-deriving a role comparison.
  const baseCapabilities = React.useMemo(
    () =>
      resolveCanvasCapabilities(
        signedOut ? "VIEW" : (accessLevel as CanvasAccessLevel),
      ),
    [accessLevel, signedOut],
  );
  // An expired login does not leave an open document: the redirect would drop
  // edits held only in this tab, and hide what the header says about them.
  const holdSignIn = rendersFromDocument(documentState);
  useEffect(
    () =>
      holdSignIn && documentSession
        ? holdLoginRedirect(() => documentSession.recheckSignIn())
        : undefined,
    [documentSession, holdSignIn],
  );
  const wasSignedOutRef = useRef(false);
  useEffect(() => {
    // Signed in again: load what the API refused meanwhile.
    if (wasSignedOutRef.current && !signedOut) {
      clearCanvasLoadError();
      void queryClient.invalidateQueries();
    }
    wasSignedOutRef.current = signedOut;
  }, [clearCanvasLoadError, queryClient, signedOut]);
  // A time-machine preview renders snapshot items under live ids: every
  // item write is off there, while restore stays with live-canvas editors.
  const { capabilities, canRestore } = React.useMemo(
    () => resolveBoardCapabilities(baseCapabilities, isTimeMachineActive),
    [baseCapabilities, isTimeMachineActive],
  );
  const canEdit = capabilities.canEditItems;
  const isOwner = capabilities.canManageCanvas;

  const {
    commitGeometry,
    nudgeGeometry,
    status: geometrySaveStatus,
    error: geometrySaveError,
  } = useItemGeometry({
    capabilities,
    onError: (error) =>
      toast.error(`Canvas item could not be saved: ${error.message}`),
  });

  // Store state. Only these values: a wheel zoom writes `currentZoom` on every
  // frame, and that must not re-render the board (IMP-103).
  const {
    gridVisible,
    setGridVisible,
    snapToGrid: snapToGridEnabled,
    setSnapToGrid: setSnapToGridEnabled,
    activeTool,
    setActiveTool,
    setZoom: setStoreZoom,
  } = useCanvasStore(
    useShallow((state) => ({
      gridVisible: state.gridVisible,
      setGridVisible: state.setGridVisible,
      snapToGrid: state.snapToGrid,
      setSnapToGrid: state.setSnapToGrid,
      activeTool: state.activeTool,
      setActiveTool: state.setActiveTool,
      setZoom: state.setZoom,
    })),
  );

  useEffect(() => {
    setStoreZoom(zoom);
  }, [zoom, setStoreZoom]);

  // Smooth camera glides (fit-to-screen, jump-to-item, follow mode, pan inertia, wheel zoom)
  const cameraRef = useRef({ x: position.x, y: position.y, zoom });
  cameraRef.current = { x: position.x, y: position.y, zoom };
  const panSamplesRef = useRef<PanVelocitySample[]>([]);
  const {
    animateTo: animateCameraTo,
    glidePan,
    wheelZoomBy,
    cancel: cancelCameraTween,
  } = useCameraTween({
    stageRef,
    getCurrent: () => cameraRef.current,
    onFrame: ({ x, y, zoom: liveZoom }) => {
      cameraRef.current = { x, y, zoom: liveZoom };
      setStoreZoom(liveZoom);
    },
    onCommit: ({ x, y, zoom: nextZoom }) => {
      setZoom(nextZoom);
      setPosition({ x, y });
    },
  });
  const [spotlightItemId, setSpotlightItemId] = useState<string | null>(null);
  const [isDragOverFiles, setIsDragOverFiles] = useState(false);
  const dragDepthRef = useRef(0);
  const addNoteShortcutRef = useRef<() => void>(() => {});
  const quickNotePendingRef = useRef(false);
  const [quickNoteDialogPos, setQuickNoteDialogPos] = useState<{
    x: number;
    y: number;
  } | null>(null);

  // IMP-045: offline, edits are kept on this device; the header shows how
  // many the server has not stored yet, including any from an earlier visit.
  const documentSaveStatus = documentSaveStatusOf(documentState);
  const documentSavingRef = useRef({ saving: false, unsaved: false });
  useEffect(() => {
    // Rows (and so the canvas index) change once the sync server has stored
    // the document changes this client made, including edits kept on this
    // device from an earlier visit.
    const unsaved = documentState.unsavedChanges > 0;
    const saving = documentState.pendingChanges > 0 || unsaved;
    const previous = documentSavingRef.current;
    if (
      previous.saving &&
      !saving &&
      (documentState.localChanges || previous.unsaved)
    ) {
      void queryClient.invalidateQueries({
        queryKey: canvasIndexKeys.all(canvasId),
      });
    }
    documentSavingRef.current = { saving, unsaved };
  }, [
    canvasId,
    documentState.localChanges,
    documentState.pendingChanges,
    documentState.unsavedChanges,
    queryClient,
  ]);
  useEffect(() => {
    // The sync server reported a change in access: reload the canvas role
    // so every surface follows it.
    if (documentState.accessRevision === 0) return;
    void queryClient.invalidateQueries({
      queryKey: canvasKeys.detail(canvasId),
    });
  }, [canvasId, documentState.accessRevision, queryClient]);

  // Mutations
  const { mutateAsync: deleteItem } = useDeleteCanvasItem();
  const { mutateAsync: createItem } = useCreateCanvasItem();
  const updateItemMutation = useUpdateCanvasItem();
  const updateThumbnail = useUpdateCanvasThumbnail();
  const { mutateAsync: restoreVersion } = useRestoreVersion();

  // History

  // Selection Hook
  const {
    isSelecting,
    selectionBox,
    startSelection,
    updateSelection,
    endSelection,
    isItemInSelection,
  } = useSelectionBox();

  // UI Dialog & Interaction State
  const [exportDialogOpen, setExportDialogOpen] = useState(false);
  const [aiDialogOpen, setAiDialogOpen] = useState(false);
  const [tagFilterOpen, setTagFilterOpen] = useState(false);
  const [versionHistoryOpen, setVersionHistoryOpen] = useState(false);
  const [serendipityOpen, setSerendipityOpen] = useState(false);
  const [sortPilesOpen, setSortPilesOpen] = useState(false);
  // After "Sort into piles" the board refetches; once the new bounds arrive,
  // zoom out so the piles (placed beside existing items) are in view.
  const [fitAfterSortFrom, setFitAfterSortFrom] = useState<string | null>(null);
  const [whisperOpen, setWhisperOpen] = useState(false);
  const [labelArrow, setLabelArrow] = useState<CanvasItem | null>(null);
  const [pendingAutopilotActions, setPendingAutopilotActions] = useState<
    AutopilotAction[]
  >([]);
  // The whole-canvas items the pending layout was computed over; the apply
  // reads versions from this set, not the viewport-loaded board items.
  const [pendingAutopilotItems, setPendingAutopilotItems] = useState<
    AutopilotItem[]
  >([]);
  // IMP-109: items from other canvases shown here, and their menu.
  const placements = useCanvasPlacements(canvasId);
  const movePlacement = useMovePlacement(canvasId);
  const removePlacement = useRemovePlacement();
  const [placementMenu, setPlacementMenu] = useState<{
    placed: PlacedItem;
    x: number;
    y: number;
  } | null>(null);
  // IMP-109: deleting items also shown on other canvases asks first.
  const [pendingSharedDelete, setPendingSharedDelete] = useState<{
    message: string;
    run: () => Promise<void>;
  } | null>(null);
  const [pendingRestoreVersionId, setPendingRestoreVersionId] = useState<
    string | null
  >(null);
  const [arOpen, setAROpen] = useState(false);

  // Item Dialogs
  const [noteDialogOpen, setNoteDialogOpen] = useState(false);
  const [bookmarkDialogOpen, setBookmarkDialogOpen] = useState(false);
  const [imageDialogOpen, setImageDialogOpen] = useState(false);
  const [pollDialogOpen, setPollDialogOpen] = useState(false);

  // Edit Dialogs
  const [editNoteDialogOpen, setEditNoteDialogOpen] = useState(false);
  const [editingNoteItem, setEditingNoteItem] = useState<CanvasItem | null>(
    null,
  );
  const [editBookmarkDialogOpen, setEditBookmarkDialogOpen] = useState(false);
  const [editingBookmarkItem, setEditingBookmarkItem] =
    useState<CanvasItem | null>(null);
  const [editImageDialogOpen, setEditImageDialogOpen] = useState(false);
  const [editingImageItem, setEditingImageItem] = useState<CanvasItem | null>(
    null,
  );
  // IMP-142: the note typed on in place, and where focus goes back after.
  const [inlineNote, setInlineNote] = useState<CanvasItem | null>(null);
  const inlineReturnFocusRef = useRef<HTMLElement | null>(null);
  // IMP-143: a new note waiting for its shared text before it is typed on.
  const [pendingInlineNoteId, setPendingInlineNoteId] = useState<string | null>(
    null,
  );

  // Selection & Context Menu
  const [selectedItemId, setSelectedItemId] = useState<string | null>(null);
  const [selectedItemIds, setSelectedItemIds] = useState<Set<string>>(
    new Set(),
  );
  const [contextMenuPosition, setContextMenuPosition] =
    useState<ContextMenuPosition | null>(null);
  const [commentsPanelOpen, setCommentsPanelOpen] = useState(false);
  const [commentsItemId, setCommentsItemId] = useState<string | null>(null);

  // Chat / Reactions Logic
  const [chatOpen, setChatOpen] = useState(false);
  const [chatPosition, setChatPosition] = useState({ x: 0, y: 0 });
  const [reactionOpen, setReactionOpen] = useState(false);
  const [reactionPosition, setReactionPosition] = useState({ x: 0, y: 0 });
  const [remoteMessages, setRemoteMessages] = useState<RemoteChatMessage[]>([]);
  const [remoteReactions, setRemoteReactions] = useState<
    RemoteReactionMessage[]
  >([]);
  const [followingUserId, setFollowingUserId] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<"manual" | "organizer">("manual");

  // Interaction Hook (Stage Events)
  const {
    handleStageMouseDown,
    handleStageMouseMove,
    handleStageMouseUp,
    handleStageClick,
    isDrawing,
    currentPath,
    currentCreation,
  } = useCanvasInteraction({
    canvasId,
    stageRef: stageRef as React.RefObject<Konva.Stage>,
    activeTool,
    canCreateItems: capabilities.canCreateItems,
    zoom,
    position,
    isSelecting,
    startSelection,
    updateSelection,
    endSelection,
    isItemInSelection,
    items, // Use filtered items for selection
    setSelectedItemIds,
    setSelectedItemId,
  });

  /**
   * IMP-109: run a delete, first saying where else the items will
   * disappear when some are also shown on other canvases.
   */
  const deleteWithWarning = async (
    targets: CanvasItem[],
    run: () => Promise<void>,
  ) => {
    let elsewhere: Awaited<ReturnType<typeof fetchPlacementsElsewhere>> = {};
    try {
      elsewhere = await fetchPlacementsElsewhere(
        canvasId,
        targets.map((item) => item.id),
      );
    } catch {
      // Without the answer, delete as before: the trash can restore it.
    }
    const shown = Object.values(elsewhere);
    if (shown.length === 0) {
      await run();
      return;
    }
    const names = Array.from(new Set(shown.flatMap((e) => e.canvasNames)));
    const count = shown.reduce((sum, e) => sum + e.count, 0);
    setPendingSharedDelete({
      message:
        names.length > 0
          ? `It will also disappear from: ${names.join(", ")}. It goes to the trash once, and restoring it brings it back everywhere.`
          : `It will also disappear from ${count} other ${count === 1 ? "canvas" : "canvases"}. It goes to the trash once, and restoring it brings it back everywhere.`,
      run,
    });
  };

  // Keyboard Hook
  const [isSpacePressed, setIsSpacePressed] = useState(false);

  useCanvasKeyboard({
    onDelete: async () => {
      if (!canEdit) return;
      if (selectedItemIds.size > 0) {
        try {
          const itemsToDelete = allItems.filter((item) =>
            selectedItemIds.has(item.id),
          );
          await deleteWithWarning(itemsToDelete, async () => {
            await Promise.all(
              itemsToDelete.map((item) =>
                deleteItem({
                  itemId: item.id,
                  version: item.version,
                  canvasId: item.canvasId,
                }),
              ),
            );
            setSelectedItemIds(new Set());
          });
        } catch (err) {
          console.error("Failed to bulk delete items:", err);
        }
      } else if (selectedItemId) {
        const selectedItem = allItems.find(
          (item) => item.id === selectedItemId,
        );
        if (selectedItem) {
          try {
            await deleteWithWarning([selectedItem], async () => {
              await deleteItem({
                itemId: selectedItem.id,
                version: selectedItem.version,
                canvasId: selectedItem.canvasId,
              });
              setSelectedItemId(null);
            });
          } catch (err) {
            console.error("Failed to delete item:", err);
          }
        }
      }
    },
    onCopy: () => {
      if (!selectedItemId) return;
      const selectedItem = allItems.find((item) => item.id === selectedItemId);
      if (selectedItem) {
        const copyData = {
          memoriaClipboard: 1,
          canvasId,
          type: selectedItem.type,
          content: selectedItem.content,
          width: selectedItem.width,
          height: selectedItem.height,
        };
        void navigator.clipboard
          .writeText(JSON.stringify(copyData))
          .catch(() => toast.error("Clipboard access was denied"));
      }
    },
    onPaste: async () => {
      if (!canEdit) return;
      try {
        let clipboardText = "";
        let clipboardImageFile: File | null = null;

        if (typeof navigator.clipboard?.read === "function") {
          try {
            const clipboardItems = await navigator.clipboard.read();
            for (const item of clipboardItems) {
              if (!clipboardImageFile) {
                const imageType = item.types.find((type) =>
                  ACCEPTED_DROP_IMAGE_MIME_TYPES.has(
                    type.split(";")[0]?.trim().toLowerCase() ?? "",
                  ),
                );
                if (imageType) {
                  const blob = await item.getType(imageType);
                  const ext = imageType.split("/")[1]?.split(";")[0] || "png";
                  clipboardImageFile = new File([blob], `pasted-image.${ext}`, {
                    type: imageType,
                  });
                }
              }
              if (!clipboardText && item.types.includes("text/plain")) {
                const blob = await item.getType("text/plain");
                clipboardText = await blob.text();
              }
            }
          } catch {
            // Fall back to readText when clipboard.read() is blocked or unsupported.
          }
        }

        if (!clipboardText && !clipboardImageFile) {
          clipboardText = (await navigator.clipboard?.readText?.()) ?? "";
        }

        const stage = stageRef.current;
        const pointer = stage?.getPointerPosition();
        const liveX = stage ? stage.x() : position.x;
        const liveY = stage ? stage.y() : position.y;
        const liveZoom = stage && stage.scaleX() > 0 ? stage.scaleX() : zoom;
        const targetPoint = pointer
          ? {
              x: (pointer.x - liveX) / liveZoom,
              y: (pointer.y - liveY) / liveZoom,
            }
          : viewportCenterWorld(position, stageSize, zoom);
        const nextZIndex =
          Math.max(0, ...allItems.map((item) => item.zIndex)) + 1;

        // 1. Internal Memoria item copy/paste (preserve exact format)
        if (clipboardText) {
          let parsed: unknown = null;
          try {
            parsed = JSON.parse(clipboardText);
          } catch {
            parsed = null;
          }
          if (
            parsed &&
            typeof parsed === "object" &&
            "memoriaClipboard" in parsed &&
            parsed.memoriaClipboard === 1 &&
            "type" in parsed &&
            typeof parsed.type === "string" &&
            Object.values(ItemType).includes(parsed.type as ItemType) &&
            "content" in parsed &&
            typeof parsed.content === "object" &&
            parsed.content !== null
          ) {
            const width =
              "width" in parsed && typeof parsed.width === "number"
                ? Math.min(2000, Math.max(40, parsed.width))
                : 200;
            const height =
              "height" in parsed && typeof parsed.height === "number"
                ? Math.min(2000, Math.max(40, parsed.height))
                : 150;
            const positionX = pointer ? targetPoint.x + 20 : 120;
            const positionY = pointer ? targetPoint.y + 20 : 120;

            const pasted = {
              canvasId,
              type: parsed.type as ItemType,
              positionX,
              positionY,
              width,
              height,
              zIndex: nextZIndex,
              content: parsed.content as CanvasItem["content"],
              tags: [],
            };
            // A picture or PDF from another canvas gets a file of its own
            // here, which only the server can make.
            const needsOwnFile =
              itemUploadId(pasted.type, pasted.content) !== null &&
              !("canvasId" in parsed && parsed.canvasId === canvasId);
            if (!needsOwnFile) {
              await createItem(pasted);
              return;
            }
            try {
              await createItem(createOnServer(pasted));
            } catch (error) {
              toast.error(
                !navigator.onLine
                  ? "Connect to the internet to paste this file."
                  : error instanceof Error
                    ? error.message
                    : "Clipboard content could not be pasted",
              );
            }
            return;
          }
        }

        // 2. Clipboard image -> upload & place Image item
        if (clipboardImageFile) {
          await handleAddImageFiles([clipboardImageFile], targetPoint);
          return;
        }

        // 3. External http(s) URL -> unfurled Bookmark card
        const pastedUrl = parseClipboardHttpUrl(clipboardText);
        if (pastedUrl) {
          const toastId = toast.loading("Adding bookmark…");
          let unfurled: {
            title?: string;
            description?: string;
            favicon?: string;
            previewImage?: string;
            siteName?: string;
            unfurledAt?: string;
          } | null = null;
          try {
            const response = await fetch("/api/v1/unfurl", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ url: pastedUrl }),
            });
            if (response.ok) {
              unfurled = (await response.json()) as {
                title?: string;
                description?: string;
                favicon?: string;
                previewImage?: string;
                siteName?: string;
                unfurledAt?: string;
              };
            }
          } catch {
            // Fall back to a plain bookmark card if unfurling fails.
          }

          const hasMetadata = Boolean(unfurled?.title || unfurled?.description);
          const height = unfurled?.previewImage ? 210 : hasMetadata ? 150 : 100;
          const width = 300;
          const created = await createItem({
            canvasId,
            type: ItemType.BOOKMARK,
            positionX: targetPoint.x - width / 2,
            positionY: targetPoint.y - height / 2,
            width,
            height,
            zIndex: nextZIndex,
            content: {
              url: pastedUrl,
              title: unfurled?.title,
              description: unfurled?.description,
              favicon: unfurled?.favicon,
              previewImage: unfurled?.previewImage,
              siteName: unfurled?.siteName,
              unfurledAt: unfurled?.unfurledAt,
              fetched: fetchedFields(unfurled),
            },
            tags: [],
          });
          setSelectedItemId(created.id);
          setSelectedItemIds(new Set([created.id]));
          toast.success("Bookmark added to the canvas.", { id: toastId });
          return;
        }

        // 4. Plain text (when not editing text) -> Sticky Note
        const trimmedText = clipboardText.trim();
        if (trimmedText && !inlineNote) {
          const width = 240;
          const height = 200;
          const created = await createItem({
            canvasId,
            type: ItemType.NOTE,
            positionX: targetPoint.x - width / 2,
            positionY: targetPoint.y - height / 2,
            width,
            height,
            zIndex: nextZIndex,
            content: plainTextToNoteContent(trimmedText),
            tags: [],
          });
          setSelectedItemId(created.id);
          setSelectedItemIds(new Set([created.id]));
        }
      } catch {
        toast.error("Clipboard content could not be pasted");
      }
    },
    onSelectAll: () => {
      const allIds = new Set(items.map((item) => item.id));
      setSelectedItemIds(allIds);
      setSelectedItemId(null);
    },
    onDuplicate: async () => {
      if (!capabilities.canCreateItems || !selectedItemId) return;
      const selectedItem = allItems.find((item) => item.id === selectedItemId);
      if (selectedItem) {
        try {
          await createItem({
            canvasId,
            type: selectedItem.type,
            positionX: selectedItem.positionX + 20,
            positionY: selectedItem.positionY + 20,
            width: selectedItem.width,
            height: selectedItem.height,
            zIndex: selectedItem.zIndex,
            content: selectedItem.content,
            tags: selectedItem.tags || [],
          });
        } catch (err) {
          console.error("Failed to duplicate item:", err);
        }
      }
    },
    onEscape: () => {
      setSelectedItemId(null);
      setSelectedItemIds(new Set());
      setContextMenuPosition(null);
    },
    onSelectTool: setActiveTool,
    onAddNote: () => addNoteShortcutRef.current(),
    enabled: !isDrawing,
    canEdit,
    isDrawing,
    stageRef: stageRef as React.RefObject<Konva.Stage>,
    onChatOpen: (pos) => {
      setChatPosition(pos);
      setChatOpen(true);
    },
    onReactionOpen: (pos) => {
      setReactionPosition(pos);
      setReactionOpen(true);
    },
    selectedItemIds,
    selectedItemId,
    allItems, // Use all items for finding targets
    nudgeItem: nudgeGeometry,
  });

  useEffect(() => {
    const itemId = searchParams.get("item");
    if (!itemId || focusedItemRef.current === itemId) return;
    const item = geometry.find((candidate) => candidate.id === itemId);
    if (!item) return;

    focusedItemRef.current = itemId;
    setSelectedItemId(itemId);
    setSelectedItemIds(new Set([itemId]));
    setSpotlightItemId(itemId);
    animateCameraTo({
      x: stageSize.width / 2 - (item.positionX + item.width / 2) * zoom,
      y: stageSize.height / 2 - (item.positionY + item.height / 2) * zoom,
      zoom,
      durationMs: 360,
    });
  }, [
    animateCameraTo,
    geometry,
    searchParams,
    stageSize.height,
    stageSize.width,
    zoom,
  ]);

  useEffect(() => {
    if (!spotlightItemId) return;
    const timer = window.setTimeout(() => setSpotlightItemId(null), 950);
    return () => window.clearTimeout(timer);
  }, [spotlightItemId]);

  // Gesture (Zoom)
  useGesture(
    {
      onPinch: ({ offset: [d] }) => {
        cancelCameraTween(false);
        setZoom(d);
      },
    },
    {
      target: containerRef,
      pinch: { scaleBounds: { min: 0.1, max: 5 }, from: () => [zoom, 0] },
      drag: { enabled: false },
    },
  );

  // Collaboration
  const { data: session } = useSession();

  const handleRemoteMessage = useCallback(
    (message: unknown) => {
      if (!message || typeof message !== "object") return;
      // IMP-104: a vote changed a poll's counts; read them again.
      // IMP-109: an item shown here changed on its home canvas.
      if (isPlacementChangedMessage(message)) {
        void queryClient.invalidateQueries({
          queryKey: placementKeys.canvas(canvasId),
        });
        return;
      }
      if (isPollChangedMessage(message)) {
        void queryClient.invalidateQueries({
          queryKey: pollKeys.canvas(canvasId),
        });
        return;
      }
      const payload = message as Record<string, unknown>;
      const position = payload.position as
        { x?: unknown; y?: unknown } | undefined;
      if (
        payload.kind === "cursor_chat" &&
        typeof payload.userId === "string" &&
        typeof payload.message === "string" &&
        typeof payload.userName === "string" &&
        typeof payload.userColor === "string" &&
        typeof position?.x === "number" &&
        typeof position.y === "number"
      ) {
        const id = Date.now().toString() + Math.random().toString();
        setRemoteMessages((prev) => [
          ...prev,
          {
            id,
            userId: payload.userId as string,
            content: payload.message as string,
            x: position.x as number,
            y: position.y as number,
            userName: payload.userName as string,
            userColor: payload.userColor as string,
          },
        ]);
        setTimeout(() => {
          setRemoteMessages((prev) => prev.filter((m) => m.id !== id));
        }, 5000);
      } else if (
        payload.kind === "reaction" &&
        typeof payload.userId === "string" &&
        typeof payload.emoji === "string" &&
        typeof payload.userName === "string" &&
        typeof position?.x === "number" &&
        typeof position.y === "number"
      ) {
        const id = Date.now().toString() + Math.random().toString();
        setRemoteReactions((prev) => [
          ...prev,
          {
            id,
            userId: payload.userId as string,
            emoji: payload.emoji as string,
            x: position.x as number,
            y: position.y as number,
            userName: payload.userName as string,
          },
        ]);
        setTimeout(() => {
          setRemoteReactions((prev) => prev.filter((r) => r.id !== id));
        }, 3000);
      }
    },
    [canvasId, queryClient],
  );

  const handleCommittedEvents = useCallback(
    async (events: CommittedCanvasItemEvent[]) => {
      await mergeCommittedCanvasItemEvents(queryClient, canvasId, events);
    },
    [canvasId, queryClient],
  );

  // Read before the item load this board rendered from.
  const getInitialEventSeed = useCallback(
    () => getCanvasEventSeed(queryClient, canvasId),
    [canvasId, queryClient],
  );

  const handleCommittedSnapshotRequired = useCallback(() => {
    void queryClient.invalidateQueries({
      queryKey: canvasItemKeys.list(canvasId),
    });
  }, [canvasId, queryClient]);

  const {
    users: collaborators,
    cursors,
    connected: collaborationConnected,
    status: collaborationStatus,
    connectionMessage: collaborationConnectionMessage,
    broadcastMessage,
    updateCursor,
    timer: sharedTimer,
    sendTimerCommand,
  } = useCollaboration({
    canvasId,
    name: session?.user?.name || "Anonymous",
    userId: session?.user?.id || "anon",
    email: session?.user?.email || "anon@example.com",
    onMessage: handleRemoteMessage,
    onCommittedEvents: handleCommittedEvents,
    onSnapshotRequired: handleCommittedSnapshotRequired,
    getInitialEventSeed,
  });

  // Follow Mode (smooth glide instead of instant snap)
  useEffect(() => {
    if (followingUserId) {
      const targetCursor = cursors.find((c) => c.userId === followingUserId);
      if (targetCursor) {
        const newX = stageSize.width / 2 - targetCursor.position.x * zoom;
        const newY = stageSize.height / 2 - targetCursor.position.y * zoom;
        animateCameraTo({ x: newX, y: newY, zoom, durationMs: 220 });
      }
    }
  }, [
    animateCameraTo,
    cursors,
    followingUserId,
    stageSize.height,
    stageSize.width,
    zoom,
  ]);

  // Space Key
  useEffect(() => {
    const isEditableTarget = (target: EventTarget | null) => {
      const el = target as HTMLElement | null;
      return (
        !!el &&
        (el.tagName === "INPUT" ||
          el.tagName === "TEXTAREA" ||
          el.isContentEditable)
      );
    };

    const handleKey = (e: KeyboardEvent) => {
      // Don't hijack Space while the user is typing in a field, dialog, or
      // the cursor-chat input — otherwise a space toggles canvas pan mode.
      if (e.code === "Space" && !isEditableTarget(e.target)) {
        setIsSpacePressed(e.type === "keydown");
      }
    };
    window.addEventListener("keydown", handleKey);
    window.addEventListener("keyup", handleKey);
    return () => {
      window.removeEventListener("keydown", handleKey);
      window.removeEventListener("keyup", handleKey);
    };
  }, []);

  // Handlers
  // Returns the create so AIDialog closes only once the note exists.
  const handleAddNoteFromAI = async (text: string): Promise<void> => {
    const { x: centerX, y: centerY } = viewportCenterWorld(
      position,
      stageSize,
      zoom,
    );

    await createItem({
      canvasId,
      type: ItemType.NOTE,
      positionX: centerX - 150,
      positionY: centerY - 100,
      width: 300,
      height: 200,
      zIndex: 100,
      tags: ["ai-generated"],
      content: { text: text },
    });
  };

  const getAIContext = () => {
    return allItems
      .filter((item) => isNoteContent(item.content))
      .map((item) => (item.content as { text?: string }).text || "")
      .filter(Boolean)
      .join("\n\n");
  };

  const handleAddSerendipityItems = async (items: any[]) => {
    const center = viewportCenterWorld(position, stageSize, zoom);
    for (const item of items) {
      await createItem({
        content: item.content,
        type: item.type,
        positionX: center.x + Math.random() * 100,
        positionY: center.y + Math.random() * 100,
        width: 300,
        height: 200,
        canvasId: canvasId,
        zIndex: allItems.length + 1,
        tags: [],
      });
    }
  };

  // The toolbar, the item list and the empty-canvas hint (IMP-141) start
  // items the same way. IMP-143: "Note" drops a note in view, ready to type.
  const addNote = useAddNote({
    canvasId,
    canCreateItems: capabilities.canCreateItems,
    liveEditing: liveEditingAvailable(documentSession, documentState),
    position,
    stageSize,
    zoom,
    items: allItems,
    createItem,
    openDialog: () => setNoteDialogOpen(true),
    onCreated: (item, inPlace) => {
      setSelectedItemId(item.id);
      setSelectedItemIds(new Set([item.id]));
      if (inPlace && viewMode === "manual") setPendingInlineNoteId(item.id);
    },
  });
  const handleAddNote = () => void addNote();
  addNoteShortcutRef.current = handleAddNote;
  const handleAddLink = () => setBookmarkDialogOpen(true);

  const handleAddTable = async () => {
    const center = viewportCenterWorld(position, stageSize, zoom);
    const table = createTable(3, 3);
    try {
      await createItem({
        content: table,
        type: ItemType.TABLE,
        positionX: center.x - tableWidth(table) / 2,
        positionY: center.y - tableHeight(table) / 2,
        width: tableWidth(table),
        height: tableHeight(table),
        canvasId: canvasId,
        zIndex: allItems.length + 1,
        tags: [],
      });
    } catch {
      toast.error("The table was not added.");
    }
  };

  /**
   * IMP-113: put dropped or chosen PDFs on the canvas, side by side from
   * `at` (world coordinates). Anything else is left to its own flow.
   */
  const pdfInputRef = useRef<HTMLInputElement>(null);
  const handleAddPdfFiles = async (
    files: File[],
    at: { x: number; y: number },
  ) => {
    if (!capabilities.canCreateItems) return;
    let zIndex = Math.max(0, ...allItems.map((item) => item.zIndex)) + 1;
    for (const [index, file] of files.entries()) {
      const toastId = toast.loading(`Adding ${file.name}…`);
      try {
        const content = await uploadPdf(canvasId, file);
        await createItem(
          pdfCardInput(
            canvasId,
            content,
            { x: at.x + index * 280, y: at.y },
            zIndex++,
          ),
        );
        toast.success(`${file.name} is on the canvas.`, { id: toastId });
      } catch (error) {
        toast.error(
          error instanceof Error ? error.message : "The PDF was not added.",
          { id: toastId },
        );
      }
    }
  };
  const handleAddImageFiles = async (
    files: File[],
    at: { x: number; y: number },
    startOffsetIndex = 0,
  ) => {
    if (!capabilities.canCreateItems) return;
    let zIndex = Math.max(0, ...allItems.map((item) => item.zIndex)) + 1;
    for (const [index, file] of files.entries()) {
      const toastId = toast.loading(`Uploading ${file.name}…`);
      try {
        const response = await uploadFileDirect(file, {
          canvasId,
          fallbackMaxBytes: PROXIED_IMAGE_MAX_BYTES,
          fallback: () => {
            const form = new FormData();
            form.append("file", file);
            form.append("canvasId", canvasId);
            return fetch("/api/v1/upload", {
              method: "POST",
              body: form,
            });
          },
        });
        if (!response.ok) {
          const errorBody = (await response.json().catch(() => null)) as {
            detail?: string;
            error?: string;
          } | null;
          throw new Error(
            errorBody?.detail || errorBody?.error || "Failed to upload image",
          );
        }
        const data = (await response.json()) as {
          url: string;
          filename?: string;
        };
        const dimensions = await measureImageDimensions(data.url);
        const { width, height } = computeImageCanvasSize(dimensions);
        const offsetX = (startOffsetIndex + index) * 320;
        const created = await createItem({
          canvasId,
          type: ItemType.IMAGE,
          positionX: at.x + offsetX - width / 2,
          positionY: at.y - height / 2,
          width,
          height,
          zIndex: zIndex++,
          content: {
            url: data.url,
            filename: (data.filename || file.name || "image").slice(0, 255),
            alt: "",
            width: dimensions.width,
            height: dimensions.height,
          },
          tags: [],
        });
        setSelectedItemId(created.id);
        setSelectedItemIds(new Set([created.id]));
        toast.success(`${file.name} is on the canvas.`, { id: toastId });
      } catch (error) {
        toast.error(
          error instanceof Error ? error.message : "The image was not added.",
          { id: toastId },
        );
      }
    }
  };
  const handleDropFiles = (event: React.DragEvent<HTMLDivElement>) => {
    const files = Array.from(event.dataTransfer?.files ?? []);
    if (!capabilities.canCreateItems || files.length === 0) return;
    event.preventDefault();
    const pdfs = files.filter(looksLikePdf);
    const images = files.filter(
      (file) => !looksLikePdf(file) && looksLikeSupportedImage(file),
    );
    if (pdfs.length + images.length < files.length) {
      toast.error(
        "Only images (PNG, JPEG, WebP, GIF) and PDFs can be dropped on the canvas.",
      );
    }
    if (pdfs.length === 0 && images.length === 0) return;
    const box = event.currentTarget.getBoundingClientRect();
    const stage = stageRef.current;
    const stageX = stage ? stage.x() : position.x;
    const stageY = stage ? stage.y() : position.y;
    const dropPoint = {
      x: (event.clientX - box.left - stageX) / zoom,
      y: (event.clientY - box.top - stageY) / zoom,
    };
    if (pdfs.length > 0) {
      void handleAddPdfFiles(pdfs, dropPoint);
    }
    if (images.length > 0) {
      void handleAddImageFiles(images, dropPoint, pdfs.length);
    }
  };

  const handleWhisperSend = async (text: string) => {
    const center = viewportCenterWorld(position, stageSize, zoom);
    await createItem({
      content: { text },
      type: ItemType.NOTE,
      positionX: center.x,
      positionY: center.y,
      width: 300,
      height: 200,
      canvasId: canvasId,
      zIndex: allItems.length + 1,
      tags: ["whisper"],
    });
    setWhisperOpen(false);
  };

  /**
   * IMP-008: the one durable geometry write. Every item type routes its move
   * and resize here, the capability contract decides whether it is permitted,
   * and the serialized queue guarantees one write per gesture.
   */
  const handleCommitGeometry = (
    item: CanvasItem,
    geometry: ItemGeometryCommit,
  ) => {
    commitGeometry(item, geometry);
  };

  /** Double-click / Enter activation, gated by the same contract. */
  const handleActivateItem = (item: CanvasItem) => {
    // Anyone who can see a PDF card can open its file (IMP-113).
    if (item.type === ItemType.PDF && isPdfContent(item.content)) {
      openPdf(item.content);
      return;
    }
    if (!capabilities.canEditItems) return;
    if (item.type === ItemType.NOTE || item.type === ItemType.TEXT) {
      handleNoteDoubleClick(item);
      return;
    }
    if (item.type === ItemType.BOOKMARK) {
      handleBookmarkDoubleClick(item);
      return;
    }
    if (item.type === ItemType.IMAGE) {
      handleImageDoubleClick(item);
      return;
    }
    if (item.type === ItemType.ARROW) setLabelArrow(item);
  };

  /** Arrow content edits (IMP-095): ends, label and line. One write each. */
  const saveArrow = (
    arrow: CanvasItem,
    data: Omit<UpdateCanvasItemInput, "version">,
  ) => {
    if (!capabilities.canEditItems) return;
    updateItemMutation.mutate(
      { itemId: arrow.id, data: { ...data, version: arrow.version } },
      {
        onError: (error) =>
          toast.error(
            error instanceof Error ? error.message : "Could not save the arrow",
          ),
      },
    );
  };

  const handleMoveArrowEnd = (
    arrow: CanvasItem,
    which: "start" | "end",
    point: { x: number; y: number },
  ) => {
    const next = moveArrowEnd(arrow, which, point, items);
    saveArrow(arrow, {
      ...next,
      content: next.content as CanvasItem["content"],
    });
  };

  /** Select an item, smoothly glide to center it, and pulse a spotlight ring. */
  const jumpToItem = (item: CanvasItem) => {
    setSelectedItemId(item.id);
    setSelectedItemIds(new Set([item.id]));
    setSpotlightItemId(item.id);
    animateCameraTo({
      x: stageSize.width / 2 - (item.positionX + item.width / 2) * zoom,
      y: stageSize.height / 2 - (item.positionY + item.height / 2) * zoom,
      zoom,
      durationMs: 360,
    });
  };

  /** Quick note recolour from the floating contextual selection toolbar. */
  const handleQuickNoteColor = (item: CanvasItem, color: NoteColorName) => {
    if (!capabilities.canEditItems) return;
    updateItemMutation.mutate(
      {
        itemId: item.id,
        data: {
          version: item.version,
          content: { ...item.content, color } as CanvasItem["content"],
        },
      },
      {
        onError: (error) =>
          toast.error(
            error instanceof Error
              ? error.message
              : "Could not change the note colour",
          ),
      },
    );
  };

  /** Keyboard nudge from the accessible item list, on the same commit path. */
  const handleNudgeItem = (
    item: CanvasItem,
    deltaX: number,
    deltaY: number,
  ) => {
    nudgeGeometry(item, deltaX, deltaY);
  };

  const handleDeleteItem = (item: CanvasItem) => {
    if (!capabilities.canDeleteItems) return;
    // The hook rolls back and shows the failure toast.
    void deleteWithWarning([item], () =>
      deleteItem({
        itemId: item.id,
        version: item.version,
        canvasId: item.canvasId,
      })
        .then(() => undefined)
        .catch(() => {}),
    );
  };

  const generateThumbnail = useCallback(
    (expectedRevision: string) => {
      if (!stageRef.current || !isOwner) return;
      try {
        const thumbnail = thumbnailDataUrl(
          stageRef.current,
          appColorTokens[themeMode].canvasBackground,
        );
        updateThumbnail.mutate({ canvasId, thumbnail, expectedRevision });
        lastThumbnailRevisionRef.current = expectedRevision;
      } catch {
        // A thumbnail is a best-effort derivative and must not interrupt editing.
      }
    },
    [canvasId, isOwner, themeMode, updateThumbnail],
  );

  useEffect(() => {
    lastThumbnailRevisionRef.current = null;
  }, [canvasId]);

  useEffect(() => {
    if (
      !isOwner ||
      totalItemCount === 0 ||
      // Revision "0" still needs a preview: seeded canvases have items but
      // no change history yet (IMP-083).
      lastThumbnailRevisionRef.current === canvasRevision
    ) {
      return;
    }
    let idleId: number | undefined;
    const timeoutId = window.setTimeout(() => {
      if ("requestIdleCallback" in window) {
        idleId = window.requestIdleCallback(
          () => generateThumbnail(canvasRevision),
          { timeout: 2_000 },
        );
      } else {
        generateThumbnail(canvasRevision);
      }
    }, 1_500);
    return () => {
      window.clearTimeout(timeoutId);
      if (idleId !== undefined && "cancelIdleCallback" in window) {
        window.cancelIdleCallback(idleId);
      }
    };
  }, [canvasRevision, generateThumbnail, isOwner, totalItemCount]);

  const handleContextMenu = (
    e: React.MouseEvent | Konva.KonvaEventObject<MouseEvent>,
    itemId: string,
  ) => {
    if (!capabilities.canCopyItems && !capabilities.canComment) return;
    if ("evt" in e) {
      e.evt.preventDefault();
      setContextMenuPosition({
        x: e.evt.clientX,
        y: e.evt.clientY,
        itemId,
      });
    } else {
      e.preventDefault();
      setContextMenuPosition({ x: e.clientX, y: e.clientY, itemId });
    }
    setSelectedItemId(itemId);
  };

  /** IMP-142: put a text cursor on the note itself, with the board in view. */
  const openInlineNote = (item: CanvasItem) => {
    const active = document.activeElement;
    inlineReturnFocusRef.current =
      active instanceof HTMLElement && active !== document.body ? active : null;
    const rect = noteScreenRect(item, position, zoom);
    if (
      rect.left < 0 ||
      rect.top < 0 ||
      rect.left + rect.width > stageSize.width ||
      rect.top + rect.height > stageSize.height
    ) {
      setPosition({
        x: stageSize.width / 2 - (item.positionX + item.width / 2) * zoom,
        y: stageSize.height / 2 - (item.positionY + item.height / 2) * zoom,
      });
    }
    setInlineNote(item);
  };
  const closeInlineNote = useCallback(() => {
    setInlineNote(null);
    const returnTo = inlineReturnFocusRef.current;
    inlineReturnFocusRef.current = null;
    if (returnTo?.isConnected) returnTo.focus();
  }, []);
  const handleNoteDoubleClick = (item: CanvasItem) => {
    if (!capabilities.canEditItems) return;
    if (item.type === ItemType.NOTE || item.type === ItemType.TEXT) {
      const liveEditing =
        liveNoteFragment(documentSession, documentState, item.id) !== null;
      if (viewMode === "manual" && editsNoteInPlace(item, zoom, liveEditing)) {
        openInlineNote(item);
        return;
      }
      setEditingNoteItem(item);
      setEditNoteDialogOpen(true);
    }
  };
  const handleBookmarkDoubleClick = (item: CanvasItem) => {
    if (!canEdit) return;
    if (item.type === ItemType.BOOKMARK) {
      setEditingBookmarkItem(item);
      setEditBookmarkDialogOpen(true);
    }
  };
  const handleImageDoubleClick = (item: CanvasItem) => {
    if (!canEdit) return;
    if (item.type === ItemType.IMAGE) {
      setEditingImageItem(item);
      setEditImageDialogOpen(true);
    }
  };
  const handleOpenComments = () => {
    if (!capabilities.canComment) return;
    if (!selectedItemId) return;
    setCommentsItemId(selectedItemId);
    setCommentsPanelOpen(true);
  };

  const handleDeleteFromMenu = () => {
    if (!canEdit) return;
    if (!selectedItemId) return;
    const selectedItem = allItems.find((item) => item.id === selectedItemId);
    if (selectedItem) {
      void deleteWithWarning([selectedItem], () =>
        deleteItem({
          itemId: selectedItem.id,
          version: selectedItem.version,
          canvasId: selectedItem.canvasId,
        })
          .then(() => undefined)
          .catch(() => {}),
      );
    }
  };

  const handleDuplicateFromMenu = () => {
    if (!canEdit) return;
    if (!selectedItemId) return;
    const selectedItem = allItems.find((item) => item.id === selectedItemId);
    if (!selectedItem) return;
    createItem({
      canvasId,
      type: selectedItem.type,
      positionX: selectedItem.positionX + 20,
      positionY: selectedItem.positionY + 20,
      width: selectedItem.width,
      height: selectedItem.height,
      zIndex: selectedItem.zIndex,
      content: selectedItem.content,
      tags: selectedItem.tags || [],
    });
  };

  const handleCopyFromMenu = () => {
    if (!selectedItemId) return;
    const selectedItem = allItems.find((item) => item.id === selectedItemId);
    if (!selectedItem) return;
    const copyData = {
      memoriaClipboard: 1,
      canvasId,
      type: selectedItem.type,
      content: selectedItem.content,
      width: selectedItem.width,
      height: selectedItem.height,
    };
    void navigator.clipboard
      .writeText(JSON.stringify(copyData))
      .catch(() => toast.error("Clipboard access was denied"));
  };

  const handleSelectItem = (id: string, multi: boolean = false) => {
    if (multi) {
      const newSet = new Set(selectedItemIds);
      if (newSet.has(id)) {
        newSet.delete(id);
      } else {
        newSet.add(id);
      }
      setSelectedItemIds(newSet);
      setSelectedItemId(null);
    } else {
      setSelectedItemId(id);
      setSelectedItemIds(new Set([id]));
    }
  };

  // Alignment Handlers (Copy/Paste from original)
  const handleAlign = (
    type: "left" | "center" | "right" | "top" | "middle" | "bottom",
  ) => {
    if (!capabilities.canMoveItems || selectedItemIds.size < 2) return;
    const selectedItems = allItems.filter((item) =>
      selectedItemIds.has(item.id),
    );
    if (selectedItems.length === 0) return;
    let minX = Infinity,
      maxX = -Infinity,
      minY = Infinity,
      maxY = -Infinity;
    selectedItems.forEach((item) => {
      minX = Math.min(minX, item.positionX);
      maxX = Math.max(maxX, item.positionX + item.width);
      minY = Math.min(minY, item.positionY);
      maxY = Math.max(maxY, item.positionY + item.height);
    });
    const centerX = minX + (maxX - minX) / 2;
    const centerY = minY + (maxY - minY) / 2;
    selectedItems.forEach((item) => {
      let newX = item.positionX;
      let newY = item.positionY;
      switch (type) {
        case "left":
          newX = minX;
          break;
        case "center":
          newX = centerX - item.width / 2;
          break;
        case "right":
          newX = maxX - item.width;
          break;
        case "top":
          newY = minY;
          break;
        case "middle":
          newY = centerY - item.height / 2;
          break;
        case "bottom":
          newY = maxY - item.height;
          break;
      }
      if (newX !== item.positionX || newY !== item.positionY) {
        commitGeometry(item, { positionX: newX, positionY: newY });
      }
    });
  };
  const handleDistribute = (type: "horizontal" | "vertical") => {
    if (!capabilities.canMoveItems || selectedItemIds.size < 3) return;
    const selectedItems = allItems.filter((item) =>
      selectedItemIds.has(item.id),
    );
    if (type === "horizontal") {
      selectedItems.sort((a, b) => a.positionX - b.positionX);
      const first = selectedItems[0];
      const last = selectedItems[selectedItems.length - 1];
      if (!first || !last) return;
      const totalWidth = last.positionX + last.width - first.positionX;
      const itemsWidth = selectedItems.reduce(
        (acc, item) => acc + item.width,
        0,
      );
      const gap = (totalWidth - itemsWidth) / (selectedItems.length - 1);
      let currentX = first.positionX;
      selectedItems.forEach((item, index) => {
        if (index > 0 && index < selectedItems.length) {
          commitGeometry(item, {
            positionX: currentX,
            positionY: item.positionY,
          });
        }
        currentX += item.width + gap;
      });
    } else {
      selectedItems.sort((a, b) => a.positionY - b.positionY);
      const first = selectedItems[0];
      const last = selectedItems[selectedItems.length - 1];
      if (!first || !last) return;
      const totalHeight = last.positionY + last.height - first.positionY;
      const itemsHeight = selectedItems.reduce(
        (acc, item) => acc + item.height,
        0,
      );
      const gap = (totalHeight - itemsHeight) / (selectedItems.length - 1);
      let currentY = first.positionY;
      selectedItems.forEach((item, index) => {
        if (index > 0 && index < selectedItems.length) {
          commitGeometry(item, {
            positionX: item.positionX,
            positionY: currentY,
          });
        }
        currentY += item.height + gap;
      });
    }
  };

  // Virtualization
  const virtualSource = React.useMemo(
    () =>
      items.map((item) => ({
        ...item,
        x: item.positionX,
        y: item.positionY,
      })),
    [items],
  );
  // IMP-103: the shown set is recomputed only when the view crosses a
  // VIEWPORT_STEP_PX step, so a pan does not re-render every item on every
  // pointer move. The window is widened by one step on each side, so it
  // always covers what is on screen at any zoom.
  const quantizedX =
    Math.floor(position.x / VIEWPORT_STEP_PX) * VIEWPORT_STEP_PX +
    VIEWPORT_STEP_PX;
  const quantizedY =
    Math.floor(position.y / VIEWPORT_STEP_PX) * VIEWPORT_STEP_PX +
    VIEWPORT_STEP_PX;
  const renderedItems = useVirtualItems(virtualSource, {
    viewport: {
      x: quantizedX,
      y: quantizedY,
      width: stageSize.width + VIEWPORT_STEP_PX * 2,
      height: stageSize.height + VIEWPORT_STEP_PX * 2,
    },
    zoom,
    padding: 500,
  });

  // IMP-103: the item layer is memoized; these keep its callbacks the same
  // between renders while always calling the latest handler.
  const layerHandlers = useRef({
    select: handleSelectItem,
    contextMenu: handleContextMenu,
    activate: handleActivateItem,
    commit: handleCommitGeometry,
    moveArrowEnd: handleMoveArrowEnd,
  });
  layerHandlers.current = {
    select: handleSelectItem,
    contextMenu: handleContextMenu,
    activate: handleActivateItem,
    commit: handleCommitGeometry,
    moveArrowEnd: handleMoveArrowEnd,
  };
  const stableSelectItem = useCallback(
    (id: string) => layerHandlers.current.select(id, false),
    [],
  );
  const stableContextMenu = useCallback(
    (...args: Parameters<typeof handleContextMenu>) =>
      layerHandlers.current.contextMenu(...args),
    [],
  );
  const stableActivateItem = useCallback(
    (item: CanvasItem) => layerHandlers.current.activate(item),
    [],
  );
  const stableCommitGeometry = useCallback(
    (item: CanvasItem, geometry: ItemGeometryCommit) =>
      layerHandlers.current.commit(item, geometry),
    [],
  );
  const stableMoveArrowEnd = useCallback(
    (...args: Parameters<typeof handleMoveArrowEnd>) =>
      layerHandlers.current.moveArrowEnd(...args),
    [],
  );

  // IMP-103: while the stage is dragged, Konva moves it itself. React's
  // position follows only when the view crosses a VIEWPORT_STEP_PX step (and
  // on drag end), so the toolbar and panels do not re-render on every
  // pointer move; the HTML overlays are shifted to match in between.
  const panOverlayRef = useRef<HTMLDivElement>(null);
  const followStagePan = (next: { x: number; y: number }) => {
    const sameStep =
      Math.floor(next.x / VIEWPORT_STEP_PX) ===
        Math.floor(position.x / VIEWPORT_STEP_PX) &&
      Math.floor(next.y / VIEWPORT_STEP_PX) ===
        Math.floor(position.y / VIEWPORT_STEP_PX);
    if (!sameStep) {
      setPosition(next);
      return;
    }
    const overlay = panOverlayRef.current;
    if (overlay)
      overlay.style.transform = `translate(${next.x - position.x}px, ${next.y - position.y}px)`;
  };
  useLayoutEffect(() => {
    if (panOverlayRef.current) panOverlayRef.current.style.transform = "";
  }, [position]);
  // The grids cover the same padded window as the drawn items.
  const gridOffset = React.useMemo(
    () => ({ x: -quantizedX / zoom, y: -quantizedY / zoom }),
    [quantizedX, quantizedY, zoom],
  );

  // Linking arrows follow their items, so they are drawn wherever their
  // stored box is (IMP-095).
  const visibleItems = React.useMemo(() => {
    const shown = new Set(renderedItems.map((item) => item.id));
    const extra = items.filter(
      (item) => !shown.has(item.id) && isLinkArrow(item),
    );
    return extra.length === 0 ? renderedItems : [...renderedItems, ...extra];
  }, [items, renderedItems]);

  const [isPresentationMode, setPresentationMode] = useState(false);
  const isPanMode =
    !isDrawing &&
    !isTimeMachineActive &&
    (isSpacePressed || activeTool === "pan");

  const handleStageDblClick = async (
    event: Konva.KonvaEventObject<MouseEvent | TouchEvent>,
  ) => {
    if (
      !canEdit ||
      !capabilities.canCreateItems ||
      activeTool !== "select" ||
      isPanMode ||
      isTimeMachineActive ||
      isPresentationMode
    ) {
      return;
    }
    const stage = event.target.getStage();
    if (!stage || event.target !== stage) return;
    const pointer = stage.getPointerPosition();
    if (!pointer) return;

    const liveX = stage.x();
    const liveY = stage.y();
    const liveZoom = stage.scaleX() > 0 ? stage.scaleX() : zoom;
    const worldPoint = {
      x: (pointer.x - liveX) / liveZoom,
      y: (pointer.y - liveY) / liveZoom,
    };
    const spot = newNotePosition(worldPoint, allItems);
    const liveEditing = liveEditingAvailable(documentSession, documentState);

    if (!liveEditing) {
      setQuickNoteDialogPos(spot);
      setNoteDialogOpen(true);
      return;
    }
    if (quickNotePendingRef.current) return;
    quickNotePendingRef.current = true;
    try {
      const created = await createItem({
        canvasId,
        type: ItemType.NOTE,
        positionX: spot.x,
        positionY: spot.y,
        width: NEW_NOTE_SIZE,
        height: NEW_NOTE_SIZE,
        zIndex: Math.max(0, ...allItems.map((item) => item.zIndex)) + 1,
        content: EMPTY_VERSIONED_NOTE_CONTENT,
        tags: [],
      });
      setSelectedItemId(created.id);
      setSelectedItemIds(new Set([created.id]));
      if (viewMode === "manual" && editsNoteInPlace(created, liveZoom, true)) {
        setPendingInlineNoteId(created.id);
      } else {
        setEditingNoteItem(created);
        setEditNoteDialogOpen(true);
      }
    } catch {
      toast.error("The note was not added.");
    } finally {
      quickNotePendingRef.current = false;
    }
  };

  // IMP-142: the in-place editor follows the note as it is panned, zoomed or
  // moved, and closes when the note is deleted or live editing stops.
  const inlineNoteItem = inlineNote
    ? (allItems.find((candidate) => candidate.id === inlineNote.id) ??
      inlineNote)
    : null;
  const inlineNoteFragment =
    inlineNote && canEdit && viewMode === "manual"
      ? liveNoteFragment(documentSession, documentState, inlineNote.id)
      : null;
  useEffect(() => {
    if (inlineNote && !inlineNoteFragment) closeInlineNote();
  }, [closeInlineNote, inlineNote, inlineNoteFragment]);
  // IMP-143: the fallback note dialog also creates its note in view.
  const viewCenter = viewportCenterWorld(position, stageSize, zoom);
  const noteDialogPosition = quickNoteDialogPos ?? {
    x: viewCenter.x - NEW_NOTE_SIZE / 2,
    y: viewCenter.y - NEW_NOTE_SIZE / 2,
  };
  useEffect(() => {
    if (!noteDialogOpen) setQuickNoteDialogPos(null);
  }, [noteDialogOpen]);
  // IMP-143: a new note opens in place as soon as its shared text is ready.
  const pendingInlineItem = pendingInlineNoteId
    ? allItems.find((candidate) => candidate.id === pendingInlineNoteId)
    : undefined;
  const pendingInlineReady =
    pendingInlineItem !== undefined &&
    canEdit &&
    liveNoteFragment(documentSession, documentState, pendingInlineItem.id) !==
      null;
  useEffect(() => {
    if (!pendingInlineItem || !pendingInlineReady) return;
    const active = document.activeElement;
    inlineReturnFocusRef.current =
      active instanceof HTMLElement && active !== document.body ? active : null;
    setPendingInlineNoteId(null);
    setInlineNote(pendingInlineItem);
  }, [pendingInlineItem, pendingInlineReady]);
  useEffect(() => {
    // Never open an editor long after the press.
    if (!pendingInlineNoteId) return;
    const timer = window.setTimeout(() => setPendingInlineNoteId(null), 5_000);
    return () => window.clearTimeout(timer);
  }, [pendingInlineNoteId]);

  const fitToScreen = useCallback(() => {
    if (
      canvasBounds?.minX === null ||
      canvasBounds?.minY === null ||
      canvasBounds?.maxX === null ||
      canvasBounds?.maxY === null ||
      !canvasBounds
    ) {
      animateCameraTo({ x: 0, y: 0, zoom: 1, durationMs: 320 });
      return;
    }
    const contentWidth = Math.max(1, canvasBounds.maxX - canvasBounds.minX);
    const contentHeight = Math.max(1, canvasBounds.maxY - canvasBounds.minY);
    const nextZoom = Math.max(
      0.1,
      Math.min(
        1,
        (stageSize.width - 96) / contentWidth,
        (stageSize.height - 96) / contentHeight,
      ),
    );
    animateCameraTo({
      x:
        stageSize.width / 2 -
        ((canvasBounds.minX + canvasBounds.maxX) / 2) * nextZoom,
      y:
        stageSize.height / 2 -
        ((canvasBounds.minY + canvasBounds.maxY) / 2) * nextZoom,
      zoom: nextZoom,
      durationMs: 340,
    });
  }, [animateCameraTo, canvasBounds, stageSize.height, stageSize.width]);

  const boundsKey = JSON.stringify(canvasBounds ?? null);
  useEffect(() => {
    if (fitAfterSortFrom !== null && fitAfterSortFrom !== boundsKey) {
      setFitAfterSortFrom(null);
      fitToScreen();
    }
  }, [boundsKey, fitAfterSortFrom, fitToScreen]);

  // Raster export (TASK-119): while set, the stage renders exactly these
  // items, unculled and unselected. Pan and zoom state are untouched.
  const [exportItems, setExportItems] = useState<CanvasItem[] | null>(null);
  const exportCommittedRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    const committed = exportCommittedRef.current;
    if (!exportItems || !committed) return;
    exportCommittedRef.current = null;
    // Two frames after the commit, so Konva has the new nodes and the
    // preloaded pictures of newly mounted image items have been set.
    requestAnimationFrame(() => requestAnimationFrame(() => committed()));
  }, [exportItems]);
  const exportCaptureRef = React.useContext(BoardExportCaptureContext);
  useEffect(() => {
    const capture: BoardExportCapture = {
      prepare: async () => {
        // A time-machine preview exports the snapshot it shows; otherwise
        // every stored item, since the board only loads the viewport.
        const captured = isTimeMachineActive
          ? items
          : await fetchAllCanvasItems(canvasId, allItems);
        await preloadItemImages(captured);
        await new Promise<void>((resolve) => {
          exportCommittedRef.current = resolve;
          setExportItems(captured);
        });
        return {
          items: captured,
          restore: () => {
            exportCommittedRef.current = null;
            setExportItems(null);
          },
        };
      },
    };
    exportCaptureRef.current = capture;
    return () => {
      if (exportCaptureRef.current === capture) {
        exportCaptureRef.current = null;
      }
    };
  }, [allItems, canvasId, exportCaptureRef, isTimeMachineActive, items]);

  return (
    <Box
      ref={containerRef}
      sx={{
        width: "100%",
        height: "100dvh",
        display: "flex",
        flexDirection: "column",
        overflow: "hidden",
        position: "relative",
      }}
    >
      <CanvasHeader
        canvasId={canvasId}
        canvasName={canvasName}
        onCanvasNameChange={isOwner ? updateCanvasName : () => {}}
        zoom={zoom}
        onZoomChange={setZoom}
        onFitToScreen={fitToScreen}
        onExport={() => setExportDialogOpen(true)}
        onVersionHistory={() => setVersionHistoryOpen(true)}
        onTagFilter={() => setTagFilterOpen(true)}
        onAI={canEdit ? () => setAiDialogOpen(true) : undefined}
        activeTagCount={selectedTags.length}
        gridVisible={gridVisible}
        onGridToggle={() => setGridVisible(!gridVisible)}
        snapEnabled={snapToGridEnabled}
        onSnapToggle={() => setSnapToGridEnabled(!snapToGridEnabled)}
        searchQuery={searchQuery}
        onSearchChange={setSearchQuery}
        collaborators={collaborators}
        collaborationConnected={collaborationConnected}
        collaborationStatus={collaborationStatus}
        onFollowUser={(userId: string) =>
          setFollowingUserId(userId === followingUserId ? null : userId)
        }
        followingUserId={followingUserId}
        viewMode={viewMode}
        onViewModeChange={setViewMode}
        onPresentationMode={() => setPresentationMode((active) => !active)}
        isPresentationMode={isPresentationMode}
        canManageCanvas={isOwner}
        isPublic={canvasIsPublic}
        access={canvasAccess}
        onAccessChange={() =>
          // The dashboard cards show it too.
          void queryClient.invalidateQueries({ queryKey: canvasKeys.all })
        }
        timer={sharedTimer}
        onTimerCommand={sendTimerCommand}
        canControlTimer={canEdit}
        saveStatus={
          updateItemMutation.isPending
            ? "saving"
            : updateItemMutation.isError
              ? updateItemMutation.error instanceof TypeError
                ? "offline/retrying"
                : isVersionConflict(updateItemMutation.error)
                  ? "conflict"
                  : "failed"
              : geometrySaveStatus !== "saved"
                ? geometrySaveStatus
                : (documentSaveStatus ??
                  (updateItemMutation.isSuccess ? "saved" : undefined))
        }
        offlineChanges={
          documentSaveStatus === "offline/retrying"
            ? documentState.unsavedChanges
            : undefined
        }
        deviceCopyFailed={documentState.deviceCopyFailed}
        syncProblem={documentSyncProblem(documentState)}
        unsavedChanges={documentState.unsavedChanges}
        onDismissSyncProblem={() => documentSession?.dismissDiscardedChanges()}
        saveError={
          updateItemMutation.isError &&
          updateItemMutation.error instanceof Error
            ? updateItemMutation.error.message
            : geometrySaveError?.message || null
        }
        onTimeMachine={() => {
          setTimeMachineActive(!isTimeMachineActive);
          if (!isTimeMachineActive && versions.length > 0) {
            setTimeMachineIndex(versions.length - 1);
          }
        }}
        onSerendipity={() => setSerendipityOpen(true)}
        onAutopilot={
          canEdit
            ? async () => {
                try {
                  const { items, actions } = await prepareAutopilot(canvasId);
                  if (actions.length > 0) {
                    setPendingAutopilotItems(items);
                    setPendingAutopilotActions(actions);
                  }
                } catch (error) {
                  toast.error(
                    error instanceof AutopilotTooLargeError
                      ? error.message
                      : "Autopilot could not load this canvas. Try again.",
                  );
                }
              }
            : undefined
        }
        onSortIntoPiles={isOwner ? () => setSortPilesOpen(true) : undefined}
        onWhisper={() => setWhisperOpen(true)}
        onAR={isArCanvasEnabled() ? () => setAROpen(true) : undefined}
      />

      {canvasLoadError && !signedOut && (
        <Box sx={{ px: 2, py: 1 }}>
          <Alert
            severity="error"
            action={
              <Button
                color="inherit"
                size="small"
                onClick={() => refreshMetadata()}
              >
                Retry
              </Button>
            }
            onClose={clearCanvasLoadError}
          >
            {canvasLoadError}
          </Alert>
        </Box>
      )}

      {collaborationConnectionMessage && !signedOut && (
        <Box sx={{ px: 2, py: 1 }}>
          <Alert
            severity="warning"
            action={
              <Button
                color="inherit"
                size="small"
                onClick={() => window.location.reload()}
              >
                Refresh
              </Button>
            }
          >
            {collaborationConnectionMessage}
          </Alert>
        </Box>
      )}

      <CanvasAccessiblePanel
        canvasId={canvasId}
        capabilities={capabilities}
        searchQuery={searchQuery}
        searchMatchIds={searchMatchIds}
        selectedItemIds={selectedItemIds}
        onSelectItem={(itemId) => handleSelectItem(itemId, false)}
        onActivateItem={handleActivateItem}
        onNudgeItem={handleNudgeItem}
        onDeleteItem={handleDeleteItem}
        onCreateItem={handleAddNote}
        canvasName={canvasName}
      />

      {viewMode === "organizer" ? (
        <CanvasOrganisedList
          canvasId={canvasId}
          items={allItems}
          itemCount={totalItemCount}
          capabilities={capabilities}
          selectedItemIds={selectedItemIds}
          onSelectItem={(itemId) => handleSelectItem(itemId, false)}
          onActivateItem={handleActivateItem}
          onNudgeItem={handleNudgeItem}
          onDeleteItem={handleDeleteItem}
          onCreateItem={() => setNoteDialogOpen(true)}
          canvasName={canvasName}
        />
      ) : (
        <Box
          ref={stageContainerRef}
          role="region"
          aria-label="Infinite canvas. An equivalent keyboard- and screen-reader-accessible item list is available from the skip control."
          onDragEnter={(event) => {
            if (
              capabilities.canCreateItems &&
              event.dataTransfer?.types.includes("Files")
            ) {
              dragDepthRef.current += 1;
              setIsDragOverFiles(true);
            }
          }}
          onDragLeave={() => {
            if (dragDepthRef.current > 0) {
              dragDepthRef.current -= 1;
              if (dragDepthRef.current === 0) setIsDragOverFiles(false);
            }
          }}
          onDragOver={(event) => {
            if (
              capabilities.canCreateItems &&
              event.dataTransfer?.types.includes("Files")
            ) {
              event.preventDefault();
              event.dataTransfer.dropEffect = "copy";
            }
          }}
          onPointerDown={() => cancelCameraTween(true)}
          onDrop={(event) => {
            dragDepthRef.current = 0;
            setIsDragOverFiles(false);
            handleDropFiles(event);
          }}
          sx={{
            flexGrow: 1,
            position: "relative",
            overflow: "hidden",
            cursor: isPanMode ? "grab" : isDrawing ? "crosshair" : "default",
            bgcolor: appColor("canvasBackground"),
          }}
        >
          {isDragOverFiles && (
            <Box
              aria-hidden
              sx={{
                position: "absolute",
                inset: 12,
                zIndex: 140,
                pointerEvents: "none",
                borderRadius: 4,
                border: "2px dashed",
                borderColor: "primary.main",
                bgcolor: (theme) => alpha(theme.palette.primary.main, 0.08),
                backdropFilter: "blur(3px)",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                animation: `fadeIn 150ms ${motion.easeOut}`,
              }}
            >
              <Paper
                elevation={0}
                sx={{
                  px: 2.5,
                  py: 1.25,
                  borderRadius: 999,
                  bgcolor: appColor("floatingSurface"),
                  border: `1px solid ${appColor("floatingBorder")}`,
                  boxShadow: appColor("floatingShadow"),
                }}
              >
                <Typography variant="subtitle2" sx={{ fontWeight: 600 }}>
                  Drop images or PDFs anywhere on the canvas
                </Typography>
              </Paper>
            </Box>
          )}
          {totalItemCount > allItems.length && (
            <Box
              role="status"
              sx={{
                position: "absolute",
                zIndex: 2,
                left: 12,
                bottom: 12,
                px: 1.25,
                py: 0.5,
                borderRadius: 1,
                bgcolor: "background.paper",
                color: "text.secondary",
                boxShadow: 1,
                pointerEvents: "none",
                fontSize: "0.75rem",
              }}
            >
              {allItems.length} detailed items in this viewport; all{" "}
              {totalItemCount} remain indexed for navigation and accessibility.
            </Box>
          )}
          {showsCanvasEmptyHint({
            viewMode,
            // A time-machine preview shows a past state, not this count.
            presenting: isPresentationMode || isTimeMachineActive,
            itemsLoaded: itemCountLoaded,
            // The board shows a new item before the index count follows.
            itemCount: Math.max(totalItemCount, allItems.length),
          }) && (
            <CanvasEmptyHint
              canEdit={canEdit}
              onAddNote={handleAddNote}
              onAddLink={handleAddLink}
            />
          )}
          {!isPresentationMode && canEdit && (
            <CanvasAddBar
              onAddNote={handleAddNote}
              onAddLink={handleAddLink}
              onAddImage={() => setImageDialogOpen(true)}
              onAddPoll={
                isLaunchCapabilityEnabled("polls")
                  ? () => setPollDialogOpen(true)
                  : undefined
              }
              onAddTable={() => void handleAddTable()}
              onAddPdf={
                capabilities.canCreateItems
                  ? () => pdfInputRef.current?.click()
                  : undefined
              }
            />
          )}
          <input
            ref={pdfInputRef}
            type="file"
            accept="application/pdf,.pdf"
            multiple
            hidden
            aria-hidden="true"
            tabIndex={-1}
            onChange={(event) => {
              const files = Array.from(event.target.files ?? []);
              event.target.value = "";
              if (files.length === 0) return;
              void handleAddPdfFiles(
                files,
                viewportCenterWorld(position, stageSize, zoom),
              );
            }}
          />
          {!isPresentationMode && (
            <CanvasViewControls
              zoom={zoom}
              onZoomChange={setZoom}
              onFitToScreen={fitToScreen}
              gridVisible={gridVisible}
              onGridToggle={() => setGridVisible(!gridVisible)}
              snapEnabled={snapToGridEnabled}
              onSnapToggle={
                canEdit
                  ? () => setSnapToGridEnabled(!snapToGridEnabled)
                  : undefined
              }
              aboveAddBar={canEdit}
            />
          )}
          {isOwner &&
            isInboxBoardName(canvasName) &&
            !isDrawing &&
            !isPresentationMode &&
            !isTimeMachineActive && (
              <HomeBoardSuggestions
                canvasId={canvasId}
                items={allItems}
                zoom={zoom}
                position={position}
                stageSize={stageSize}
              />
            )}
          {!isDrawing && !isPresentationMode && (
            <UploadNoteOffer
              canvasId={canvasId}
              canEdit={canEdit}
              selectedItem={
                selectedItemIds.size <= 1
                  ? (allItems.find((item) => item.id === selectedItemId) ??
                    null)
                  : null
              }
              getViewportCenter={() =>
                viewportCenterWorld(position, stageSize, zoom)
              }
            />
          )}

          <Stage
            width={stageSize.width}
            height={stageSize.height}
            scaleX={zoom}
            scaleY={zoom}
            x={position.x}
            y={position.y}
            draggable={isPanMode}
            onDragStart={(event) => {
              if (event.target !== event.target.getStage()) return;
              cancelCameraTween(false);
              panSamplesRef.current = [
                {
                  x: event.target.x(),
                  y: event.target.y(),
                  t: performance.now(),
                },
              ];
            }}
            onDragMove={(event) => {
              const next = stageDragPosition(event);
              if (!next) return;
              panSamplesRef.current.push({
                x: next.x,
                y: next.y,
                t: performance.now(),
              });
              if (panSamplesRef.current.length > 8) {
                panSamplesRef.current.shift();
              }
              followStagePan(next);
            }}
            onDragEnd={(event) => {
              const next = stageDragPosition(event);
              if (!next) return;
              const { vx, vy } = computePanReleaseVelocity(
                panSamplesRef.current,
                performance.now(),
              );
              panSamplesRef.current = [];
              glidePan({ x: next.x, y: next.y, vx, vy });
            }}
            onWheel={(event) => {
              event.evt.preventDefault();
              const stage = event.target.getStage();
              const pointer = stage?.getPointerPosition();
              if (!stage || !pointer) return;
              const factor = event.evt.deltaY > 0 ? 1 / 1.1 : 1.1;

              if (isDiscreteWheelEvent(event.evt)) {
                wheelZoomBy({
                  factor,
                  pointerX: pointer.x,
                  pointerY: pointer.y,
                });
                return;
              }

              cancelCameraTween(false);
              const liveZoom = stage.scaleX() > 0 ? stage.scaleX() : zoom;
              const nextZoom = clampZoom(liveZoom * factor);
              // The stage's own offset: mid-pan, React's position may lag.
              const worldX = (pointer.x - stage.x()) / liveZoom;
              const worldY = (pointer.y - stage.y()) / liveZoom;
              setZoom(nextZoom);
              setPosition({
                x: pointer.x - worldX * nextZoom,
                y: pointer.y - worldY * nextZoom,
              });
            }}
            onMouseDown={isPanMode ? undefined : handleStageMouseDown}
            onMouseMove={(event) => {
              if (!isPanMode) handleStageMouseMove(event);
              const stage = event.target.getStage();
              const pointer = stage?.getPointerPosition();
              if (stage && pointer) {
                updateCursor(
                  (pointer.x - stage.x()) / zoom,
                  (pointer.y - stage.y()) / zoom,
                );
              }
            }}
            onMouseUp={isPanMode ? undefined : handleStageMouseUp}
            onClick={handleStageClick}
            onDblClick={(event) => {
              void handleStageDblClick(event);
            }}
            onDblTap={(event) => {
              void handleStageDblClick(event);
            }}
            ref={stageRef}
            onContextMenu={(e) => e.evt.preventDefault()}
          >
            <DotOverlay
              width={stageSize.width + VIEWPORT_STEP_PX * 2}
              height={stageSize.height + VIEWPORT_STEP_PX * 2}
              zoom={zoom}
              gridSize={20}
              offset={gridOffset}
              visible={!gridVisible}
              stroke={CANVAS_PALETTE[themeMode].dot}
            />
            <GridOverlay
              width={stageSize.width + VIEWPORT_STEP_PX * 2}
              height={stageSize.height + VIEWPORT_STEP_PX * 2}
              zoom={zoom}
              gridSize={20}
              offset={gridOffset}
              visible={gridVisible}
              stroke={gridStroke}
            />
            <CanvasItemLayer
              items={exportItems ?? visibleItems}
              allItems={exportItems ?? items}
              onMoveArrowEnd={exportItems ? undefined : stableMoveArrowEnd}
              selectedItemIds={exportItems ? NO_SELECTION : selectedItemIds}
              isSelecting={exportItems ? false : isSelecting}
              selectionBox={exportItems ? null : selectionBox}
              capabilities={capabilities}
              onSelectItem={stableSelectItem}
              onContextMenu={stableContextMenu}
              onActivateItem={stableActivateItem}
              onCommitGeometry={stableCommitGeometry}
              searchActive={!exportItems && Boolean(searchQuery.trim())}
              searchMatchIds={searchMatchIds}
            />
            <PlacementLayer
              canvasId={canvasId}
              // An export draws its own full list, shown items included.
              placed={exportItems ? [] : (placements.data ?? [])}
              canMove={canEdit}
              onMove={(placementId, x, y) =>
                movePlacement.mutate(
                  { placementId, positionX: x, positionY: y },
                  {
                    onError: () =>
                      toast.error("The item could not be moved here."),
                  },
                )
              }
              onMenu={(placed, x, y) => setPlacementMenu({ placed, x, y })}
            />
            <DrawingPreview
              currentPath={currentPath}
              currentCreation={currentCreation}
              zoom={zoom}
              previewStroke={CANVAS_PALETTE[themeMode].ink}
            />
          </Stage>

          {inlineNoteItem && inlineNoteFragment && (
            <NoteInlineEditor
              item={inlineNoteItem}
              fragment={inlineNoteFragment}
              position={position}
              zoom={zoom}
              viewportHeight={stageSize.height}
              onClose={closeInlineNote}
              onTags={() => {
                closeInlineNote();
                setEditingNoteItem(inlineNoteItem);
                setEditNoteDialogOpen(true);
              }}
            />
          )}

          {chatOpen && (
            <CursorChat
              x={chatPosition.x}
              y={chatPosition.y}
              onSendMessage={(msg) => {
                const stage = stageRef.current;
                if (stage) {
                  const ptr = stage.getPointerPosition();
                  if (ptr) {
                    const canvasX = (ptr.x - position.x) / zoom;
                    const canvasY = (ptr.y - position.y) / zoom;
                    broadcastMessage({
                      kind: "cursor_chat",
                      message: msg,
                      position: { x: canvasX, y: canvasY },
                    });
                  }
                }
                setChatOpen(false);
              }}
              onClose={() => setChatOpen(false)}
            />
          )}

          {reactionOpen && (
            <ReactionSelector
              x={reactionPosition.x}
              y={reactionPosition.y}
              onSelect={(emoji) => {
                const stage = stageRef.current;
                if (stage) {
                  const ptr = stage.getPointerPosition();
                  if (ptr) {
                    const canvasX = (ptr.x - position.x) / zoom;
                    const canvasY = (ptr.y - position.y) / zoom;
                    broadcastMessage({
                      kind: "reaction",
                      emoji: emoji,
                      position: { x: canvasX, y: canvasY },
                    });
                  }
                }
                setReactionOpen(false);
              }}
              onClose={() => setReactionOpen(false)}
            />
          )}

          {/* IMP-103: shifted by followStagePan while a pan is in flight. */}
          <Box
            ref={panOverlayRef}
            sx={{
              position: "absolute",
              inset: 0,
              pointerEvents: "none",
            }}
          >
            {cursors
              .filter((cursor) => cursor.userId !== session?.user?.id)
              .map((cursor) => {
                const collaborator = collaborators.find(
                  (candidate) => candidate.userId === cursor.userId,
                );
                const screenX = cursor.position.x * zoom + position.x;
                const screenY = cursor.position.y * zoom + position.y;
                return (
                  <RemoteCursor
                    key={cursor.userId}
                    userId={cursor.userId}
                    name={
                      collaborator?.name ||
                      collaborator?.email ||
                      "Collaborator"
                    }
                    color={cursor.color}
                    x={screenX}
                    y={screenY}
                  />
                );
              })}

            {remoteMessages.map((msg) => {
              const screenX = msg.x * zoom + position.x;
              const screenY = msg.y * zoom + position.y;
              return (
                <RemoteCursorChat
                  key={msg.id}
                  x={screenX}
                  y={screenY}
                  message={msg.content}
                  senderName={msg.userName}
                  color={msg.userColor}
                />
              );
            })}

            {remoteReactions.map((reaction) => {
              const screenX = reaction.x * zoom + position.x;
              const screenY = reaction.y * zoom + position.y;
              return (
                <RemoteReaction
                  key={reaction.id}
                  x={screenX}
                  y={screenY}
                  emoji={reaction.emoji}
                  senderName={reaction.userName}
                />
              );
            })}
          </Box>

          {spotlightItemId &&
            (() => {
              const focused = allItems.find((i) => i.id === spotlightItemId);
              if (!focused) return null;
              return (
                <Box
                  aria-hidden
                  sx={{
                    position: "absolute",
                    left: focused.positionX * zoom + position.x - 6,
                    top: focused.positionY * zoom + position.y - 6,
                    width: focused.width * zoom + 12,
                    height: focused.height * zoom + 12,
                    borderRadius: 3.5,
                    border: "3px solid",
                    borderColor: "primary.main",
                    pointerEvents: "none",
                    zIndex: 15,
                    animation: "pulse 0.85s ease-out 1",
                  }}
                />
              );
            })()}

          {selectedItemId &&
            selectedItemIds.size === 1 &&
            !isPresentationMode &&
            !isDrawing &&
            !inlineNoteItem &&
            (() => {
              const selectedItem = allItems.find(
                (candidate) => candidate.id === selectedItemId,
              );
              if (!selectedItem) return null;
              return (
                <CanvasSelectionToolbar
                  item={selectedItem}
                  capabilities={capabilities}
                  zoom={zoom}
                  position={position}
                  stageSize={stageSize}
                  onEdit={() => handleActivateItem(selectedItem)}
                  onDuplicate={handleDuplicateFromMenu}
                  onComments={handleOpenComments}
                  onDelete={handleDeleteFromMenu}
                  onMore={(point) =>
                    setContextMenuPosition({
                      x: point.x,
                      y: point.y,
                      itemId: selectedItem.id,
                    })
                  }
                  onNoteColor={
                    selectedItem.type === ItemType.NOTE
                      ? (color) => handleQuickNoteColor(selectedItem, color)
                      : undefined
                  }
                />
              );
            })()}

          {selectedItemId &&
            selectedItemIds.size === 1 &&
            !isPresentationMode && (
              <Box
                sx={{ position: "absolute", top: 16, right: 16, zIndex: 10 }}
              >
                <LinkedItemsPanel
                  itemId={selectedItemId}
                  items={items}
                  onJump={jumpToItem}
                />
              </Box>
            )}

          {selectedItemIds.size > 1 && (
            <Box
              sx={{
                position: "absolute",
                top: 16,
                display: "flex",
                justifyContent: "center",
                width: "100%",
                pointerEvents: "none",
                zIndex: 10,
              }}
            >
              <Box sx={{ pointerEvents: "auto" }}>
                <AlignmentToolbar
                  onAlign={handleAlign}
                  onDistribute={handleDistribute}
                />
              </Box>
            </Box>
          )}

          {!isPresentationMode && canEdit && activeTool === "draw" && (
            <Box
              sx={{
                position: "absolute",
                bottom: { xs: 72, sm: 84 },
                left: "50%",
                transform: "translateX(-50%)",
                zIndex: 105,
              }}
            >
              <DrawingToolbar />
            </Box>
          )}
        </Box>
      )}

      <TableCellDialog items={allItems} />
      <ArrowLabelDialog
        content={(labelArrow?.content as ArrowContent | undefined) ?? null}
        onClose={() => setLabelArrow(null)}
        onSave={(content) => {
          if (labelArrow) {
            saveArrow(labelArrow, {
              content: content as CanvasItem["content"],
            });
          }
          setLabelArrow(null);
        }}
      />

      <CanvasDialogs
        // Read-only while a version is previewed: its items carry live ids,
        // so a colour or a duplicate would change the live canvas.
        capabilities={capabilities}
        canRestore={canRestore}
        canvasId={canvasId}
        canvasName={canvasName}
        items={allItems}
        stageRef={stageRef as React.RefObject<Konva.Stage>}
        collaborators={collaborators}
        noteDialogOpen={noteDialogOpen}
        setNoteDialogOpen={setNoteDialogOpen}
        noteDialogPosition={noteDialogPosition}
        bookmarkDialogOpen={bookmarkDialogOpen}
        setBookmarkDialogOpen={setBookmarkDialogOpen}
        imageDialogOpen={imageDialogOpen}
        setImageDialogOpen={setImageDialogOpen}
        pollDialogOpen={pollDialogOpen}
        setPollDialogOpen={setPollDialogOpen}
        editNoteDialogOpen={editNoteDialogOpen}
        setEditNoteDialogOpen={setEditNoteDialogOpen}
        editingNoteItem={editingNoteItem}
        setEditingNoteItem={setEditingNoteItem}
        editBookmarkDialogOpen={editBookmarkDialogOpen}
        setEditBookmarkDialogOpen={setEditBookmarkDialogOpen}
        editingBookmarkItem={editingBookmarkItem}
        setEditingBookmarkItem={setEditingBookmarkItem}
        editImageDialogOpen={editImageDialogOpen}
        setEditImageDialogOpen={setEditImageDialogOpen}
        editingImageItem={editingImageItem}
        setEditingImageItem={setEditingImageItem}
        versionHistoryOpen={versionHistoryOpen}
        setVersionHistoryOpen={setVersionHistoryOpen}
        exportDialogOpen={exportDialogOpen}
        setExportDialogOpen={setExportDialogOpen}
        tagFilterOpen={tagFilterOpen}
        setTagFilterOpen={setTagFilterOpen}
        allTags={allTags || []}
        selectedTags={selectedTags}
        setSelectedTags={setSelectedTags}
        tagCounts={tagCounts || {}}
        contextMenuPosition={contextMenuPosition}
        setContextMenuPosition={setContextMenuPosition}
        onDeleteFromMenu={handleDeleteFromMenu}
        onDuplicate={handleDuplicateFromMenu}
        onCopy={handleCopyFromMenu}
        onOpenComments={handleOpenComments}
        commentsPanelOpen={commentsPanelOpen}
        setCommentsPanelOpen={setCommentsPanelOpen}
        commentsItemId={commentsItemId}
        setCommentsItemId={setCommentsItemId}
        aiDialogOpen={aiDialogOpen}
        setAiDialogOpen={setAiDialogOpen}
        onAddNoteFromAI={handleAddNoteFromAI}
        getAIContext={getAIContext}
        serendipityOpen={serendipityOpen}
        setSerendipityOpen={setSerendipityOpen}
        onAddSerendipityItems={handleAddSerendipityItems}
        whisperOpen={whisperOpen}
        setWhisperOpen={setWhisperOpen}
        onWhisperSend={handleWhisperSend}
        arOpen={arOpen}
        setAROpen={setAROpen}
      />

      {isTimeMachineActive && (
        <TimeMachineControl
          versions={versions}
          currentIndex={timeMachineIndex}
          onChange={setTimeMachineIndex}
          onExit={() => setTimeMachineActive(false)}
          onRestore={
            canRestore
              ? async (version) => {
                  setPendingRestoreVersionId(version.id);
                }
              : undefined
          }
        />
      )}
      {isOwner && (
        <SortIntoPilesDialog
          canvasId={canvasId}
          open={sortPilesOpen}
          onClose={() => setSortPilesOpen(false)}
          onApplied={() => setFitAfterSortFrom(boundsKey)}
        />
      )}
      <PlacementMenu
        state={placementMenu}
        canRemove={canEdit}
        onClose={() => setPlacementMenu(null)}
        onRemove={(placed) =>
          removePlacement.mutate(
            {
              canvasId,
              placementId: placed.placementId,
              itemId: placed.item.id,
            },
            {
              onError: () =>
                toast.error("The item could not be taken off this canvas."),
            },
          )
        }
      />
      <ConfirmDialog
        open={pendingSharedDelete !== null}
        title="Delete an item shown on other canvases?"
        message={pendingSharedDelete?.message ?? ""}
        confirmLabel="Delete everywhere"
        destructive
        onClose={() => setPendingSharedDelete(null)}
        onConfirm={async () => {
          const pending = pendingSharedDelete;
          setPendingSharedDelete(null);
          await pending?.run();
        }}
      />
      <ConfirmDialog
        open={pendingAutopilotActions.length > 0}
        title="Auto-organise this canvas?"
        message={`This moves ${pendingAutopilotActions.length} items in one step.`}
        confirmLabel="Apply layout"
        onClose={() => setPendingAutopilotActions([])}
        onConfirm={async () => {
          if (
            documentSession?.acceptsWrites &&
            pendingAutopilotActions.every((action) =>
              documentSession.hasItem(action.itemId),
            )
          ) {
            // One document change, stored by the sync server in one
            // transaction like the batch request below.
            try {
              documentSession.updateItems(
                pendingAutopilotActions.map((action) => ({
                  itemId: action.itemId,
                  changes: {
                    positionX: action.newPosition.x,
                    positionY: action.newPosition.y,
                  },
                })),
              );
            } catch {
              toast.error(
                "The layout could not be applied. Refresh and try again.",
              );
              return;
            }
            setPendingAutopilotActions([]);
            return;
          }
          const itemsToUpdate = pendingAutopilotActions.flatMap((action) => {
            const item = pendingAutopilotItems.find(
              (candidate) => candidate.id === action.itemId,
            );
            return item
              ? [
                  {
                    id: item.id,
                    version: item.version,
                    positionX: action.newPosition.x,
                    positionY: action.newPosition.y,
                  },
                ]
              : [];
          });
          const applied = await runConfirmAction(async () => {
            const response = await fetch("/api/v1/canvas-items", {
              method: "PATCH",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ canvasId, items: itemsToUpdate }),
            });
            if (!response.ok) throw new Error(`HTTP ${response.status}`);
          }, "The layout could not be applied. Refresh and try again.");
          // A failure keeps the dialog open so the layout can be retried.
          if (!applied) return;
          setPendingAutopilotActions([]);
          await queryClient.invalidateQueries({
            queryKey: canvasItemKeys.list(canvasId),
          });
        }}
      />
      <ConfirmDialog
        open={Boolean(pendingRestoreVersionId)}
        title="Restore canvas version?"
        message="The canvas will change to this version. Its current state is saved as a version first, so you can undo this."
        confirmLabel="Restore"
        onClose={() => setPendingRestoreVersionId(null)}
        onConfirm={async () => {
          if (!pendingRestoreVersionId) return;
          const versionId = pendingRestoreVersionId;
          let restored = true;
          try {
            const answer = await restoreVersion({ canvasId, versionId });
            const notice = movedCardsNotice(answer.movedItemCount);
            if (notice) toast.info(notice);
          } catch (error) {
            restored = false;
            // A full history stops the restore before any change (IMP-160);
            // Version history offers restoring without saving.
            toast.error(
              isVersionHistoryFull(error)
                ? `${error.message} Open Version history to choose.`
                : "The version could not be restored. Try again.",
            );
          }
          // A failure keeps the dialog open so the restore can be retried.
          if (!restored) return;
          setPendingRestoreVersionId(null);
          setTimeMachineActive(false);
          await queryClient.invalidateQueries({
            queryKey: canvasItemKeys.list(canvasId),
          });
        }}
      />
    </Box>
  );
}
