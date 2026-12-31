/** A person's editor: a live document connected to one sync replica. */
import { HocuspocusProvider } from "@hocuspocus/provider";
import WebSocket from "ws";
import * as Y from "yjs";
import {
  applyItemState,
  documentItems,
} from "@/lib/collaboration/sync/document-items";
import {
  COLLABORATION_SYNC_PATH,
  createCanvasItemId,
} from "@/lib/collaboration/sync/protocol";
import { ItemType } from "@/types/canvas";
import { APP_URL, noteBody, type DrillUser } from "./stack";

export interface SyncClient {
  provider: HocuspocusProvider;
  doc: Y.Doc;
  /** When each item first showed up in this document. */
  seen: Map<string, number>;
  addNote(text: string): string;
  /** Everything typed here has been confirmed as stored by the server. */
  isSaved(): boolean;
}

export function connect(
  replicaUrl: string,
  canvasId: string,
  user: DrillUser,
): SyncClient {
  const headers = { origin: APP_URL, cookie: user.cookie };
  class SessionWebSocket extends WebSocket {
    constructor(address: string) {
      super(address, { headers });
    }
  }
  const doc = new Y.Doc();
  const provider = new HocuspocusProvider({
    url: `${replicaUrl.replace("http", "ws")}${COLLABORATION_SYNC_PATH}`,
    name: canvasId,
    document: doc,
    token: "",
    WebSocketPolyfill: SessionWebSocket,
  });
  const seen = new Map<string, number>();
  documentItems(doc).observe((event) => {
    for (const id of event.keysChanged)
      if (!seen.has(id)) seen.set(id, Date.now());
  });
  return {
    provider,
    doc,
    seen,
    addNote(text) {
      const id = createCanvasItemId();
      const { canvasId: _canvas, ...note } = noteBody(canvasId, text);
      doc.transact(() =>
        applyItemState(documentItems(doc), id, {
          ...note,
          id,
          type: ItemType.NOTE,
        }),
      );
      return id;
    },
    isSaved: () => provider.isSynced && !provider.hasUnsyncedChanges,
  };
}
