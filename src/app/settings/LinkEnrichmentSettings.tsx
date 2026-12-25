"use client";

import React, { useEffect, useState } from "react";
import { toast } from "sonner";
import {
  Alert,
  Box,
  Button,
  ListItem,
  ListItemText,
  Skeleton,
  Stack,
  Switch,
  TextField,
} from "@mui/material";
import {
  TAGGING_RULES_EXAMPLE,
  TAGGING_RULES_MAX_CHARS,
} from "@/lib/ai/tagging-rules";

const ENDPOINT = "/api/v1/ai/link-enrichment";

interface LinkEnrichmentPayload {
  autoEnrichLinks: boolean;
  /** Saved links go to the AI provider (IMP-170); off until chosen. */
  aiEnrichLinks?: boolean;
  aiConfigured: boolean;
  aiProvider?: string | null;
  aiSource?: "user" | "server" | string | null;
  webArchiveAvailable?: boolean;
  webArchiveLookup?: boolean;
  taggingRules?: string;
}

type LinkSettingsChange = Partial<
  Pick<
    LinkEnrichmentPayload,
    "autoEnrichLinks" | "aiEnrichLinks" | "webArchiveLookup" | "taggingRules"
  >
>;

/** Where AI requests would go, in plain words (IMP-170). */
function aiDestination(data: LinkEnrichmentPayload) {
  const name = data.aiProvider ? ` (${data.aiProvider})` : "";
  return data.aiSource === "server"
    ? `this Memoria's AI provider${name}`
    : `your AI provider${name}`;
}

/**
 * Settings switches for saved links: keeping the page's own details and text,
 * and, as a separate choice, sending links to AI for a title, tags and a
 * summary (IMP-170).
 */
export function LinkEnrichmentSettings() {
  const [data, setData] = useState<LinkEnrichmentPayload | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [rules, setRules] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    void fetch(ENDPOINT, { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error("Link enrichment request failed");
        const payload = (await response.json()) as LinkEnrichmentPayload;
        setData(payload);
        setRules(payload.taggingRules ?? "");
      })
      .catch((error) => {
        if ((error as Error).name !== "AbortError") setLoadFailed(true);
      });
    return () => controller.abort();
  }, []);

  const toggle = async (change: LinkSettingsChange) => {
    setSaving(true);
    try {
      const response = await fetch(ENDPOINT, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(change),
      });
      if (!response.ok) throw new Error("Save failed");
      const payload = (await response.json()) as LinkEnrichmentPayload;
      setData(payload);
      if (change.taggingRules !== undefined) {
        setRules(payload.taggingRules ?? "");
        toast.success(
          payload.taggingRules
            ? "Your tagging rules are saved."
            : "Tagging is back to the standard rules.",
        );
      }
    } catch {
      toast.error("Could not save the link setting.");
    } finally {
      setSaving(false);
    }
  };

  if (loadFailed) {
    return <Alert severity="error">Failed to load the link setting.</Alert>;
  }
  if (!data) return <Skeleton variant="rounded" height={58} />;

  return (
    <Stack spacing={1} sx={{ mt: 2 }}>
      <ListItem component="div" disablePadding sx={{ px: 1, gap: 2 }}>
        <ListItemText
          primary="Keep page details and text"
          secondary="Links you save get the page's own title, description and picture. Memoria keeps a copy of the page's text, so you can still read and search it if the site changes. Nothing here goes to AI."
        />
        <Switch
          checked={data.autoEnrichLinks}
          disabled={saving}
          onChange={(event) =>
            void toggle({ autoEnrichLinks: event.target.checked })
          }
          slotProps={{
            input: { "aria-label": "Keep page details and text" },
          }}
        />
      </ListItem>
      <ListItem component="div" disablePadding sx={{ px: 1, gap: 2 }}>
        <ListItemText
          primary="Title, tag and summarize links with AI"
          secondary={
            data.aiConfigured
              ? `Off until you turn it on. Sends each saved link's address, title, description and page text to ${aiDestination(data)} for a clear title, a few tags, a two-line summary and finding similar links. Titles and tags you set yourself are kept.`
              : "Add an AI provider above first. Until then, nothing about your links goes to AI."
          }
          sx={{ overflowWrap: "anywhere" }}
        />
        <Switch
          checked={Boolean(data.aiEnrichLinks)}
          disabled={
            saving ||
            !data.autoEnrichLinks ||
            (!data.aiConfigured && !data.aiEnrichLinks)
          }
          onChange={(event) =>
            void toggle({ aiEnrichLinks: event.target.checked })
          }
          slotProps={{
            input: { "aria-label": "Title, tag and summarize links with AI" },
          }}
        />
      </ListItem>
      {data.webArchiveAvailable && (
        <ListItem component="div" disablePadding sx={{ px: 1, gap: 2 }}>
          <ListItemText
            primary="Find web-archive copies of saved links"
            secondary="Asks the Internet Archive (archive.org) whether it has a copy of each link you save, so you can open it if the site goes away. This sends the link's address to archive.org."
          />
          <Switch
            checked={Boolean(data.webArchiveLookup)}
            disabled={saving || !data.autoEnrichLinks}
            onChange={(event) =>
              void toggle({ webArchiveLookup: event.target.checked })
            }
            slotProps={{
              input: { "aria-label": "Find web-archive copies of saved links" },
            }}
          />
        </ListItem>
      )}
      <Box sx={{ px: 1, pt: 1 }}>
        <TextField
          label="How should things be tagged?"
          placeholder={`For example: ${TAGGING_RULES_EXAMPLE}`}
          helperText={`In your own words. New automatic tags follow these rules; tags you set yourself are never replaced. Leave it empty for the standard tags. ${rules.length}/${TAGGING_RULES_MAX_CHARS}`}
          value={rules}
          onChange={(event) =>
            setRules(event.target.value.slice(0, TAGGING_RULES_MAX_CHARS))
          }
          slotProps={{ htmlInput: { maxLength: TAGGING_RULES_MAX_CHARS } }}
          multiline
          minRows={2}
          fullWidth
        />
        <Box sx={{ display: "flex", justifyContent: "flex-end", mt: 1 }}>
          <Button
            variant="outlined"
            disabled={saving || rules === (data.taggingRules ?? "")}
            onClick={() => void toggle({ taggingRules: rules })}
          >
            Save tagging rules
          </Button>
        </Box>
      </Box>
    </Stack>
  );
}
