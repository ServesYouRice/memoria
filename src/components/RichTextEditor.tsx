"use client";

import React from "react";
import { useEditor, EditorContent } from "@tiptap/react";
import Placeholder from "@tiptap/extension-placeholder";
import Collaboration from "@tiptap/extension-collaboration";
import type * as Y from "yjs";
import {
  normalizeNoteContent,
  type TiptapNode,
  type VersionedNoteContent,
} from "@/lib/rich-text/note-format";
import {
  collaborativeNoteExtensions,
  standaloneNoteExtensions,
} from "@/lib/collaboration/sync/note-schema";
import { toCanonicalNoteDocument } from "@/lib/rich-text/editor-json";
import {
  Box,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Divider,
  IconButton,
  TextField,
  Tooltip,
  ToggleButton,
  ToggleButtonGroup,
  type SxProps,
  type Theme,
} from "@mui/material";
import {
  FormatBold,
  FormatItalic,
  FormatStrikethrough,
  Code,
  FormatQuote,
  FormatListBulleted,
  FormatListNumbered,
  Link as LinkIcon,
} from "@mui/icons-material";

export const EMPTY_TIPTAP_DOCUMENT: TiptapNode = {
  type: "doc",
  content: [{ type: "paragraph", content: [] }],
};

export const EMPTY_VERSIONED_NOTE_CONTENT: VersionedNoteContent = {
  formatVersion: 1,
  document: EMPTY_TIPTAP_DOCUMENT,
  plainText: "",
  text: "<p></p>",
};

type EditorContentValue =
  VersionedNoteContent | { text?: string } | string | null;

function documentForEditor(content: EditorContentValue): TiptapNode {
  if (content && typeof content === "object" && "formatVersion" in content) {
    return content.document;
  }

  if (typeof content === "string") {
    try {
      return normalizeNoteContent({ text: content }).document;
    } catch {
      return EMPTY_TIPTAP_DOCUMENT;
    }
  }

  if (
    content &&
    typeof content === "object" &&
    typeof content.text === "string"
  ) {
    try {
      return normalizeNoteContent(content).document;
    } catch {
      return EMPTY_TIPTAP_DOCUMENT;
    }
  }

  return EMPTY_TIPTAP_DOCUMENT;
}

function stableNoteNode(node: TiptapNode): unknown {
  return {
    type: node.type,
    attrs: node.attrs,
    text: node.text,
    marks: node.marks?.length
      ? node.marks
          .map((mark) => ({ type: mark.type, href: mark.attrs?.href }))
          .sort((left, right) =>
            `${left.type}:${left.href ?? ""}`.localeCompare(
              `${right.type}:${right.href ?? ""}`,
            ),
          )
      : undefined,
    content:
      node.type === "text" || node.type === "hardBreak"
        ? undefined
        : (node.content ?? []).map(stableNoteNode),
  };
}

/**
 * Whether two note documents hold the same content, whatever their key
 * order, mark order or whether empty nodes carry `content: []`. ProseMirror's
 * toJSON and the note validator write the same document differently.
 */
export function noteDocumentsEqual(left: unknown, right: unknown): boolean {
  return (
    JSON.stringify(stableNoteNode(toCanonicalNoteDocument(left))) ===
    JSON.stringify(stableNoteNode(toCanonicalNoteDocument(right)))
  );
}

export interface RichTextEditorProps {
  content: EditorContentValue;
  onChange: (content: VersionedNoteContent) => void;
  placeholder?: string;
  minHeight?: number;
  editable?: boolean;
  /**
   * IMP-042: edit this shared note text live instead of `content`; every
   * keystroke reaches the canvas document. The extensions are fixed when the
   * editor is created, so key the component by fragment.
   */
  collaboration?: { fragment: Y.XmlFragment };
  /** Put the cursor at the end of the text once the editor is ready. */
  autoFocus?: boolean;
  /**
   * IMP-142: no border of its own, for an editor drawn as the item it edits
   * (the in-place note editor). The parent styles the text area through
   * `contentSx` and may place the formatting bar through `toolbarSx`.
   */
  frameless?: boolean;
  toolbarSx?: SxProps<Theme>;
  contentSx?: SxProps<Theme>;
}

function sxList(sx: SxProps<Theme> | undefined) {
  return Array.isArray(sx) ? sx : sx ? [sx] : [];
}

export function RichTextEditor({
  content,
  onChange,
  placeholder = "Start typing...",
  minHeight = 200,
  editable = true,
  collaboration,
  autoFocus = false,
  frameless = false,
  toolbarSx,
  contentSx,
}: RichTextEditorProps) {
  const [linkDialogOpen, setLinkDialogOpen] = React.useState(false);
  const [linkUrl, setLinkUrl] = React.useState("");
  const shared = Boolean(collaboration);
  // The document this editor last emitted, so the parent echoing it back as
  // `content` never replaces the text (and the selection) mid-typing.
  const lastEmittedRef = React.useRef<TiptapNode | null>(null);
  const initialDocument = React.useMemo(
    () => documentForEditor(content),
    [content],
  );
  const editor = useEditor({
    // Its <style> element carries no nonce, so the Content-Security-Policy
    // blocks it; src/app/tiptap.css holds the same rules.
    injectCSS: false,
    extensions: collaboration
      ? [
          // The sync server's note schema, so the editor can only produce
          // text the server accepts.
          ...collaborativeNoteExtensions(),
          Placeholder.configure({ placeholder }),
          Collaboration.configure({ fragment: collaboration.fragment }),
        ]
      : [...standaloneNoteExtensions(), Placeholder.configure({ placeholder })],
    ...(collaboration ? {} : { content: initialDocument }),
    editable,
    onUpdate: ({ editor }) => {
      // getJSON() omits empty `content` and writes attribute defaults; the
      // adapter gives the validator (and later submit) canonical input.
      const document = toCanonicalNoteDocument(editor.getJSON());
      lastEmittedRef.current = document;
      try {
        onChange(
          normalizeNoteContent(
            { formatVersion: 1, document },
            { allowEmpty: shared },
          ),
        );
      } catch {
        // Keep the draft versioned while it is temporarily empty. Submit
        // validation still runs normalizeNoteContent and visibly rejects it.
        onChange({
          formatVersion: 1,
          document,
          plainText: editor.getText(),
          text: editor.getHTML(),
        });
      }
    },
  });

  React.useEffect(() => {
    // Shared text is never replaced from props: that would overwrite what
    // collaborators are typing.
    if (editor && !shared) {
      const nextDocument = documentForEditor(content);
      if (
        lastEmittedRef.current &&
        noteDocumentsEqual(lastEmittedRef.current, nextDocument)
      )
        return;
      if (!noteDocumentsEqual(editor.getJSON(), nextDocument)) {
        editor.commands.setContent(nextDocument, { emitUpdate: false });
        lastEmittedRef.current = null;
      }
    }
  }, [editor, content, shared]);

  React.useEffect(() => {
    if (editor) {
      editor.setEditable(editable);
    }
  }, [editor, editable]);

  React.useEffect(() => {
    if (!editor || !autoFocus) return;
    // After the shared text has been drawn into the editor, so "end" is the
    // end of the note rather than of an empty document.
    const timer = window.setTimeout(() => {
      if (!editor.isDestroyed) editor.commands.focus("end");
    }, 0);
    return () => window.clearTimeout(timer);
  }, [editor, autoFocus]);

  if (!editor) {
    return null;
  }

  const addLink = () => {
    setLinkUrl(editor.getAttributes("link").href ?? "");
    setLinkDialogOpen(true);
  };

  const applyLink = () => {
    const url = linkUrl.trim();
    if (url) editor.chain().focus().setLink({ href: url }).run();
    else editor.chain().focus().unsetLink().run();
    setLinkDialogOpen(false);
  };

  const getActiveFormats = () => {
    const formats: string[] = [];
    if (editor.isActive("bold")) formats.push("bold");
    if (editor.isActive("italic")) formats.push("italic");
    if (editor.isActive("strike")) formats.push("strike");
    if (editor.isActive("code")) formats.push("code");
    return formats;
  };

  return (
    <Box
      sx={
        frameless
          ? { position: "relative" }
          : {
              border: 1,
              borderColor: "divider",
              borderRadius: 1,
              overflow: "hidden",
            }
      }
    >
      {editable && (
        <Box
          sx={[
            {
              borderBottom: 1,
              borderColor: "divider",
              bgcolor: "background.paper",
              p: 1,
              display: "flex",
              flexWrap: "wrap",
              gap: 0.5,
              alignItems: "center",
            },
            ...sxList(toolbarSx),
          ]}
        >
          {/* Text formatting */}
          <ToggleButtonGroup
            size="small"
            value={getActiveFormats()}
            aria-label="text formatting"
          >
            <ToggleButton
              value="bold"
              onClick={() => editor.chain().focus().toggleBold().run()}
              selected={editor.isActive("bold")}
            >
              <Tooltip title="Bold (Ctrl+B)">
                <FormatBold fontSize="small" />
              </Tooltip>
            </ToggleButton>
            <ToggleButton
              value="italic"
              onClick={() => editor.chain().focus().toggleItalic().run()}
              selected={editor.isActive("italic")}
            >
              <Tooltip title="Italic (Ctrl+I)">
                <FormatItalic fontSize="small" />
              </Tooltip>
            </ToggleButton>
            <ToggleButton
              value="strike"
              onClick={() => editor.chain().focus().toggleStrike().run()}
              selected={editor.isActive("strike")}
            >
              <Tooltip title="Strikethrough">
                <FormatStrikethrough fontSize="small" />
              </Tooltip>
            </ToggleButton>
            <ToggleButton
              value="code"
              onClick={() => editor.chain().focus().toggleCode().run()}
              selected={editor.isActive("code")}
            >
              <Tooltip title="Inline code">
                <Code fontSize="small" />
              </Tooltip>
            </ToggleButton>
          </ToggleButtonGroup>

          <Divider orientation="vertical" flexItem />

          {/* Headings */}
          <ToggleButtonGroup size="small" exclusive>
            <ToggleButton
              value="h1"
              onClick={() =>
                editor.chain().focus().toggleHeading({ level: 1 }).run()
              }
              selected={editor.isActive("heading", { level: 1 })}
            >
              <Tooltip title="Heading 1">
                <Box component="span" sx={{ fontSize: 12, fontWeight: 700 }}>
                  H1
                </Box>
              </Tooltip>
            </ToggleButton>
            <ToggleButton
              value="h2"
              onClick={() =>
                editor.chain().focus().toggleHeading({ level: 2 }).run()
              }
              selected={editor.isActive("heading", { level: 2 })}
            >
              <Tooltip title="Heading 2">
                <Box component="span" sx={{ fontSize: 12, fontWeight: 700 }}>
                  H2
                </Box>
              </Tooltip>
            </ToggleButton>
            <ToggleButton
              value="h3"
              onClick={() =>
                editor.chain().focus().toggleHeading({ level: 3 }).run()
              }
              selected={editor.isActive("heading", { level: 3 })}
            >
              <Tooltip title="Heading 3">
                <Box component="span" sx={{ fontSize: 12, fontWeight: 700 }}>
                  H3
                </Box>
              </Tooltip>
            </ToggleButton>
          </ToggleButtonGroup>

          <Divider orientation="vertical" flexItem />

          {/* Lists */}
          <ToggleButtonGroup size="small">
            <ToggleButton
              value="bullet"
              onClick={() => editor.chain().focus().toggleBulletList().run()}
              selected={editor.isActive("bulletList")}
            >
              <Tooltip title="Bullet list">
                <FormatListBulleted fontSize="small" />
              </Tooltip>
            </ToggleButton>
            <ToggleButton
              value="numbered"
              onClick={() => editor.chain().focus().toggleOrderedList().run()}
              selected={editor.isActive("orderedList")}
            >
              <Tooltip title="Numbered list">
                <FormatListNumbered fontSize="small" />
              </Tooltip>
            </ToggleButton>
          </ToggleButtonGroup>

          <Divider orientation="vertical" flexItem />

          {/* Other formatting */}
          <IconButton
            size="small"
            onClick={() => editor.chain().focus().toggleBlockquote().run()}
            color={editor.isActive("blockquote") ? "primary" : "default"}
            aria-label="Quote"
          >
            <Tooltip title="Quote">
              <FormatQuote fontSize="small" />
            </Tooltip>
          </IconButton>

          <IconButton
            size="small"
            onClick={addLink}
            color={editor.isActive("link") ? "primary" : "default"}
            aria-label="Add link"
          >
            <Tooltip title="Add link">
              <LinkIcon fontSize="small" />
            </Tooltip>
          </IconButton>
        </Box>
      )}

      <Box
        sx={[
          {
            minHeight,
            maxHeight: editable ? 600 : "none",
            overflow: "auto",
            p: 2,
            "& .ProseMirror": {
              outline: "none",
              minHeight: editable ? minHeight - 32 : "auto",
              "& p.is-editor-empty:first-of-type::before": {
                content: "attr(data-placeholder)",
                float: "left",
                color: "text.secondary",
                pointerEvents: "none",
                height: 0,
              },
              "& h1": {
                fontSize: "2em",
                fontWeight: "bold",
                marginTop: "0.67em",
                marginBottom: "0.67em",
              },
              "& h2": {
                fontSize: "1.5em",
                fontWeight: "bold",
                marginTop: "0.75em",
                marginBottom: "0.75em",
              },
              "& h3": {
                fontSize: "1.17em",
                fontWeight: "bold",
                marginTop: "0.83em",
                marginBottom: "0.83em",
              },
              "& ul, & ol": {
                paddingLeft: "2em",
                marginTop: "0.5em",
                marginBottom: "0.5em",
              },
              "& blockquote": {
                borderLeft: "3px solid",
                borderColor: "divider",
                paddingLeft: "1em",
                marginLeft: 0,
                marginRight: 0,
                fontStyle: "italic",
              },
              "& code": {
                backgroundColor: "action.hover",
                padding: "0.2em 0.4em",
                borderRadius: "3px",
                fontSize: "0.9em",
                fontFamily: "monospace",
              },
              "& pre": {
                backgroundColor: "action.hover",
                borderRadius: "5px",
                padding: "0.75em 1em",
                overflow: "auto",
                "& code": {
                  backgroundColor: "transparent",
                  padding: 0,
                },
              },
              "& a": {
                color: "primary.main",
                textDecoration: "underline",
                cursor: "pointer",
              },
            },
          },
          ...sxList(contentSx),
        ]}
      >
        <EditorContent editor={editor} />
      </Box>
      <Dialog
        open={linkDialogOpen}
        onClose={() => setLinkDialogOpen(false)}
        fullWidth
        maxWidth="xs"
      >
        <DialogTitle>Add link</DialogTitle>
        <DialogContent>
          <TextField
            autoFocus
            fullWidth
            margin="dense"
            label="URL"
            type="url"
            value={linkUrl}
            onChange={(event) => setLinkUrl(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                applyLink();
              }
            }}
            helperText="Leave empty to remove the current link."
          />
        </DialogContent>
        <DialogActions>
          <Button onClick={() => setLinkDialogOpen(false)}>Cancel</Button>
          <Button variant="contained" onClick={applyLink}>
            Apply
          </Button>
        </DialogActions>
      </Dialog>
    </Box>
  );
}
