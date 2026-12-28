"use client";

import React, { useState } from "react";
import {
  Alert,
  Box,
  Button,
  Chip,
  Divider,
  LinearProgress,
  Paper,
  Stack,
  Typography,
} from "@mui/material";
import SmartToyIcon from "@mui/icons-material/SmartToy";
import VpnKeyIcon from "@mui/icons-material/VpnKey";
import LinkIcon from "@mui/icons-material/Link";
import RestoreIcon from "@mui/icons-material/Restore";
import PendingActionsIcon from "@mui/icons-material/PendingActions";
import CheckCircleOutlineIcon from "@mui/icons-material/CheckCircleOutlined";
import CloseIcon from "@mui/icons-material/Close";
import PlayArrowIcon from "@mui/icons-material/PlayArrow";
import {
  useAgentIntegrations,
  useAgentProfiles,
  useAgentProviders,
  useAgentTimelinePages,
  useApproveSuggestion,
  useDisableAgentProfile,
  useExecuteSuggestion,
  useRejectSuggestion,
  useRevertChangeSet,
  type ChangeSetRecord,
  type SuggestionRecord,
} from "@/lib/hooks/use-agent-control";

function getSuggestionColor(status: SuggestionRecord["status"]) {
  switch (status) {
    case "OPEN":
      return "warning";
    case "APPROVED":
      return "info";
    case "EXECUTED":
      return "success";
    case "REJECTED":
    case "EXPIRED":
      return "default";
    default:
      return "default";
  }
}

function getChangeSetColor(status: ChangeSetRecord["status"]) {
  switch (status) {
    case "COMPLETED":
      return "success";
    case "REVERTED":
      return "warning";
    case "FAILED":
      return "error";
    default:
      return "default";
  }
}

function hasExpired(suggestion: SuggestionRecord) {
  return new Date(suggestion.expiresAt).getTime() <= Date.now();
}

/** What the owner should know, and can do, about a run that was cut off. */
function interruptedRunText(suggestion: SuggestionRecord) {
  const expired = hasExpired(suggestion);
  if (suggestion.kind === "EXTERNAL_ACTION") {
    return `This run did not finish. The request may still have reached the other service: check there${
      expired
        ? ". The suggestion has expired and cannot be approved again; reject it to close it."
        : " before you approve it again, or reject it."
    }`;
  }
  if (suggestion.mayHaveFinished) {
    return `This run did not finish properly. Its change may already have been made: check your canvases${
      expired
        ? ". The suggestion has expired and cannot be approved again; reject it to close it."
        : " before you approve it again, or reject it."
    }`;
  }
  return expired
    ? "This run stopped before it changed anything. The suggestion has expired and cannot be approved again; reject it to close it."
    : "This run stopped before it finished. Approve it to try again, or reject it.";
}

/**
 * A section whose query failed. Shown instead of its empty-state text, which
 * would otherwise claim there is nothing to review. The message is generic:
 * server error bodies are not rendered here.
 */
function SectionError({
  message,
  retryLabel,
  onRetry,
}: {
  message: string;
  retryLabel: string;
  onRetry: () => void;
}) {
  return (
    <Alert
      severity="error"
      action={
        <Button
          color="inherit"
          size="small"
          aria-label={retryLabel}
          onClick={onRetry}
        >
          Retry
        </Button>
      }
    >
      {message}
    </Alert>
  );
}

const PAGE_SIZE = 12;
const ACTIONABLE_SUGGESTION_STATUSES = ["OPEN", "APPROVED", "EXECUTING"];

/** Pages can overlap after a refetch; keep the first copy of each record. */
function uniqueById<T extends { id: string }>(records: T[]) {
  return [...new Map(records.map((record) => [record.id, record])).values()];
}

export function AgentControlCenter() {
  const profilesQuery = useAgentProfiles();
  const providersQuery = useAgentProviders();
  const integrationsQuery = useAgentIntegrations();
  // The queue lists what can still be acted on and the rollback list what can
  // still be reverted, both filtered on the server and read page by page, so
  // newer resolved records cannot push an older actionable one out of reach.
  const suggestionPages = useAgentTimelinePages("suggestions", PAGE_SIZE, {
    suggestionStatuses: ACTIONABLE_SUGGESTION_STATUSES,
  });
  const changeSetPages = useAgentTimelinePages("changeSets", PAGE_SIZE, {
    revertableOnly: true,
  });
  const approveSuggestion = useApproveSuggestion();
  const rejectSuggestion = useRejectSuggestion();
  const executeSuggestion = useExecuteSuggestion();
  const revertChangeSet = useRevertChangeSet();
  const disableAgentProfile = useDisableAgentProfile();

  const [feedback, setFeedback] = useState<{
    severity: "success" | "error";
    message: string;
  } | null>(null);

  const isLoading =
    profilesQuery.isLoading ||
    providersQuery.isLoading ||
    integrationsQuery.isLoading ||
    suggestionPages.isLoading ||
    changeSetPages.isLoading;

  // A query that failed before ever returning data has nothing to show.
  const profilesFailed = profilesQuery.isError && !profilesQuery.data;
  const providersFailed = providersQuery.isError && !providersQuery.data;
  const integrationsFailed =
    integrationsQuery.isError && !integrationsQuery.data;
  const suggestionsFailed = suggestionPages.isError && !suggestionPages.data;
  const changeSetsFailed = changeSetPages.isError && !changeSetPages.data;

  const agentProfiles = profilesQuery.data?.agentProfiles || [];
  const providerSlots = providersQuery.data?.providerSlots || [];
  const credentials = providersQuery.data?.credentials || [];
  const integrationAccounts = integrationsQuery.data?.integrationAccounts || [];
  const suggestions = uniqueById(
    (suggestionPages.data?.pages ?? []).flatMap((page) => page.suggestions),
  );
  const changeSets = uniqueById(
    (changeSetPages.data?.pages ?? []).flatMap((page) => page.changeSets),
  );

  const profilesById = new Map(
    agentProfiles.map((profile) => [profile.id, profile]),
  );

  async function runAction(
    handler: () => Promise<unknown>,
    successMessage: string,
    fallbackMessage: string,
  ) {
    try {
      await handler();
      setFeedback({ severity: "success", message: successMessage });
    } catch (error) {
      setFeedback({
        severity: "error",
        message: error instanceof Error ? error.message : fallbackMessage,
      });
    }
  }

  return (
    <Paper
      variant="outlined"
      sx={{
        p: { xs: 2.5, sm: 3.5 },
        borderRadius: 3,
      }}
    >
      {isLoading && <LinearProgress sx={{ mb: 2 }} />}

      <Stack
        direction={{ xs: "column", lg: "row" }}
        spacing={2}
        sx={{
          justifyContent: "space-between",
          alignItems: { xs: "flex-start", lg: "center" },
          mb: 3,
        }}
      >
        <Box>
          <Stack
            direction="row"
            spacing={1}
            sx={{
              alignItems: "center",
              mb: 1,
            }}
          >
            <SmartToyIcon color="primary" />
            <Typography
              variant="h6"
              sx={{
                fontWeight: 700,
              }}
            >
              AI helpers and history
            </Typography>
          </Stack>
          <Typography
            variant="body2"
            sx={{
              color: "text.secondary",
            }}
          >
            See your AI helpers, the AI services you connected, suggestions
            waiting for you, and what AI has changed.
          </Typography>
        </Box>
        <Stack
          direction="row"
          spacing={1}
          sx={{
            flexWrap: "wrap",
          }}
        >
          {profilesQuery.data && (
            <Chip
              label={`${agentProfiles.length} helpers`}
              color="primary"
              variant="outlined"
            />
          )}
          {providersQuery.data && (
            <Chip
              label={`${credentials.length} of ${providerSlots.length} services connected`}
              variant="outlined"
            />
          )}
          {integrationsQuery.data && (
            <Chip
              label={`${integrationAccounts.length} integrations`}
              variant="outlined"
            />
          )}
        </Stack>
      </Stack>

      {feedback && (
        <Alert
          severity={feedback.severity}
          onClose={() => setFeedback(null)}
          sx={{ mb: 3 }}
        >
          {feedback.message}
        </Alert>
      )}

      <Box
        sx={{
          display: "grid",
          gridTemplateColumns: { xs: "1fr", xl: "repeat(3, minmax(0, 1fr))" },
          gap: 3,
          mb: 3,
        }}
      >
        <Paper variant="outlined" sx={{ p: 2.5, borderRadius: 3 }}>
          <Stack
            direction="row"
            spacing={1}
            sx={{
              alignItems: "center",
              mb: 1.5,
            }}
          >
            <SmartToyIcon color="primary" />
            <Typography
              variant="subtitle1"
              sx={{
                fontWeight: 700,
              }}
            >
              AI helpers
            </Typography>
          </Stack>
          <Stack spacing={1.25}>
            {profilesFailed ? (
              <SectionError
                message="AI helpers could not be loaded."
                retryLabel="Retry loading AI helpers"
                onRetry={() => void profilesQuery.refetch()}
              />
            ) : agentProfiles.length === 0 ? (
              <Alert severity="info">No AI helpers set up yet.</Alert>
            ) : (
              agentProfiles.map((profile) => (
                <Paper
                  key={profile.id}
                  variant="outlined"
                  sx={{ p: 1.5, borderRadius: 2 }}
                >
                  <Stack spacing={0.75}>
                    <Stack
                      direction="row"
                      spacing={1}
                      sx={{
                        alignItems: "center",
                        justifyContent: "space-between",
                      }}
                    >
                      <Typography
                        variant="subtitle2"
                        sx={{
                          fontWeight: 700,
                        }}
                      >
                        {profile.name}
                      </Typography>
                      <Chip
                        label={profile.status.toLowerCase()}
                        size="small"
                        variant="outlined"
                      />
                    </Stack>
                    <Typography
                      variant="body2"
                      sx={{
                        color: "text.secondary",
                      }}
                    >
                      Max rung {profile.maxCapabilityRung} · enabled{" "}
                      {profile.enabledRungs.join(", ")}
                    </Typography>
                    <Typography
                      variant="caption"
                      sx={{
                        color: "text.secondary",
                      }}
                    >
                      {profile.integrationAccounts.length} integration
                      account(s)
                    </Typography>
                    {profile.status === "ACTIVE" && (
                      <Box>
                        <Button
                          size="small"
                          color="inherit"
                          disabled={disableAgentProfile.isPending}
                          onClick={() =>
                            void runAction(
                              () => disableAgentProfile.mutateAsync(profile.id),
                              `${profile.name} can no longer use Memoria.`,
                              "Failed to turn off this agent.",
                            )
                          }
                        >
                          Turn off access
                        </Button>
                      </Box>
                    )}
                  </Stack>
                </Paper>
              ))
            )}
          </Stack>
        </Paper>

        <Paper variant="outlined" sx={{ p: 2.5, borderRadius: 3 }}>
          <Stack
            direction="row"
            spacing={1}
            sx={{
              alignItems: "center",
              mb: 1.5,
            }}
          >
            <VpnKeyIcon color="primary" />
            <Typography
              variant="subtitle1"
              sx={{
                fontWeight: 700,
              }}
            >
              Connected AI services
            </Typography>
          </Stack>
          <Stack spacing={1.25}>
            {providersFailed && (
              <SectionError
                message="Connected AI services could not be loaded."
                retryLabel="Retry loading provider credentials"
                onRetry={() => void providersQuery.refetch()}
              />
            )}
            {providerSlots.map((slot) => {
              const configured = credentials.filter(
                (credential) => credential.provider === slot.provider,
              );
              return (
                <Paper
                  key={slot.provider}
                  variant="outlined"
                  sx={{ p: 1.5, borderRadius: 2 }}
                >
                  <Stack spacing={0.75}>
                    <Stack
                      direction="row"
                      spacing={1}
                      sx={{
                        alignItems: "center",
                        justifyContent: "space-between",
                      }}
                    >
                      <Typography
                        variant="subtitle2"
                        sx={{
                          fontWeight: 700,
                        }}
                      >
                        {slot.label}
                      </Typography>
                      <Chip
                        label={
                          configured.length > 0
                            ? `${configured.length} configured`
                            : "not connected"
                        }
                        size="small"
                        color={configured.length > 0 ? "success" : "default"}
                        variant="outlined"
                      />
                    </Stack>
                    <Typography
                      variant="caption"
                      sx={{
                        color: "text.secondary",
                      }}
                    >
                      {slot.suggestedModels.join(", ")}
                    </Typography>
                  </Stack>
                </Paper>
              );
            })}
          </Stack>
        </Paper>

        <Paper variant="outlined" sx={{ p: 2.5, borderRadius: 3 }}>
          <Stack
            direction="row"
            spacing={1}
            sx={{
              alignItems: "center",
              mb: 1.5,
            }}
          >
            <LinkIcon color="primary" />
            <Typography
              variant="subtitle1"
              sx={{
                fontWeight: 700,
              }}
            >
              Integrations
            </Typography>
          </Stack>
          <Stack spacing={1.25}>
            {integrationsFailed ? (
              <SectionError
                message="Integrations could not be loaded."
                retryLabel="Retry loading integrations"
                onRetry={() => void integrationsQuery.refetch()}
              />
            ) : integrationAccounts.length === 0 ? (
              <Alert severity="info">No integrations connected yet.</Alert>
            ) : (
              integrationAccounts.map((integration) => (
                <Paper
                  key={integration.id}
                  variant="outlined"
                  sx={{ p: 1.5, borderRadius: 2 }}
                >
                  <Stack spacing={0.75}>
                    <Stack
                      direction="row"
                      spacing={1}
                      sx={{
                        alignItems: "center",
                        justifyContent: "space-between",
                      }}
                    >
                      <Typography
                        variant="subtitle2"
                        sx={{
                          fontWeight: 700,
                        }}
                      >
                        {integration.providerType}
                      </Typography>
                      <Chip
                        label={integration.status.toLowerCase()}
                        size="small"
                        variant="outlined"
                      />
                    </Stack>
                    <Typography
                      variant="body2"
                      sx={{
                        color: "text.secondary",
                      }}
                    >
                      {integration.externalAccountId}
                    </Typography>
                    <Typography
                      variant="caption"
                      sx={{
                        color: "text.secondary",
                      }}
                    >
                      Agent{" "}
                      {profilesById.get(integration.agentProfileId)?.name ||
                        integration.agentProfileId}
                    </Typography>
                  </Stack>
                </Paper>
              ))
            )}
          </Stack>
        </Paper>
      </Box>

      <Box
        sx={{
          display: "grid",
          gridTemplateColumns: { xs: "1fr", xl: "1.2fr 1fr" },
          gap: 3,
        }}
      >
        <Paper variant="outlined" sx={{ p: 2.5, borderRadius: 3 }}>
          <Stack
            direction="row"
            spacing={1}
            sx={{
              alignItems: "center",
              mb: 1.5,
            }}
          >
            <PendingActionsIcon color="primary" />
            <Typography
              variant="subtitle1"
              sx={{
                fontWeight: 700,
              }}
            >
              Suggestions waiting
            </Typography>
          </Stack>
          <Typography
            variant="body2"
            sx={{
              color: "text.secondary",
              mb: 2,
            }}
          >
            Approve or reject each suggestion. Bigger changes ask you to confirm
            a second time.
          </Typography>

          <Stack spacing={1.5}>
            {suggestionsFailed ? (
              <SectionError
                message="Agent activity could not be loaded."
                retryLabel="Retry loading suggestions"
                onRetry={() => void suggestionPages.refetch()}
              />
            ) : suggestions.length === 0 ? (
              <Alert severity="info">
                No suggestions are waiting for review.
              </Alert>
            ) : (
              suggestions.map((suggestion) => (
                <Paper
                  key={suggestion.id}
                  variant="outlined"
                  sx={{ p: 1.5, borderRadius: 2.5 }}
                >
                  <Stack spacing={1}>
                    <Stack
                      direction="row"
                      spacing={1}
                      sx={{
                        justifyContent: "space-between",
                        alignItems: "center",
                      }}
                    >
                      <Stack
                        direction="row"
                        spacing={1}
                        sx={{
                          alignItems: "center",
                          flexWrap: "wrap",
                        }}
                      >
                        <Chip
                          label={
                            suggestion.interrupted
                              ? "interrupted"
                              : suggestion.status.toLowerCase()
                          }
                          size="small"
                          color={
                            suggestion.interrupted
                              ? "error"
                              : getSuggestionColor(suggestion.status)
                          }
                          variant="outlined"
                        />
                        <Chip
                          label={suggestion.kind
                            .replaceAll("_", " ")
                            .toLowerCase()}
                          size="small"
                          variant="outlined"
                        />
                      </Stack>
                      <Typography
                        variant="caption"
                        sx={{
                          color: "text.secondary",
                        }}
                      >
                        {new Date(suggestion.createdAt).toLocaleString()}
                      </Typography>
                    </Stack>
                    <Typography
                      variant="subtitle2"
                      sx={{
                        fontWeight: 700,
                      }}
                    >
                      {suggestion.summary}
                    </Typography>
                    <Typography
                      variant="caption"
                      sx={{
                        color: "text.secondary",
                      }}
                    >
                      Agent{" "}
                      {suggestion.agentProfileId
                        ? profilesById.get(suggestion.agentProfileId)?.name ||
                          suggestion.agentProfileId
                        : "system/user"}
                    </Typography>
                    {suggestion.interrupted && (
                      <Alert severity="warning">
                        {interruptedRunText(suggestion)}
                      </Alert>
                    )}
                    <Stack direction={{ xs: "column", sm: "row" }} spacing={1}>
                      <Button
                        size="small"
                        variant="outlined"
                        startIcon={<CheckCircleOutlineIcon />}
                        disabled={
                          (suggestion.status !== "OPEN" &&
                            !suggestion.interrupted) ||
                          (suggestion.interrupted && hasExpired(suggestion)) ||
                          approveSuggestion.isPending
                        }
                        onClick={() =>
                          runAction(
                            () => approveSuggestion.mutateAsync(suggestion.id),
                            "Suggestion approved.",
                            "Failed to approve suggestion.",
                          )
                        }
                      >
                        Approve
                      </Button>
                      <Button
                        size="small"
                        variant="outlined"
                        color="inherit"
                        startIcon={<CloseIcon />}
                        disabled={
                          (!["OPEN", "APPROVED"].includes(suggestion.status) &&
                            !suggestion.interrupted) ||
                          rejectSuggestion.isPending
                        }
                        onClick={() =>
                          runAction(
                            () => rejectSuggestion.mutateAsync(suggestion.id),
                            "Suggestion rejected.",
                            "Failed to reject suggestion.",
                          )
                        }
                      >
                        Reject
                      </Button>
                      <Button
                        size="small"
                        variant="contained"
                        startIcon={<PlayArrowIcon />}
                        disabled={
                          suggestion.status !== "APPROVED" ||
                          executeSuggestion.isPending
                        }
                        onClick={() =>
                          runAction(
                            () => executeSuggestion.mutateAsync(suggestion.id),
                            "Suggestion executed.",
                            "Failed to execute suggestion.",
                          )
                        }
                      >
                        Execute
                      </Button>
                    </Stack>
                  </Stack>
                </Paper>
              ))
            )}
            {suggestionPages.hasNextPage && (
              <Button
                size="small"
                disabled={suggestionPages.isFetchingNextPage}
                onClick={() => void suggestionPages.fetchNextPage()}
              >
                Load more suggestions
              </Button>
            )}
          </Stack>
        </Paper>

        <Paper variant="outlined" sx={{ p: 2.5, borderRadius: 3 }}>
          <Stack
            direction="row"
            spacing={1}
            sx={{
              alignItems: "center",
              mb: 1.5,
            }}
          >
            <RestoreIcon color="primary" />
            <Typography
              variant="subtitle1"
              sx={{
                fontWeight: 700,
              }}
            >
              Undo and history
            </Typography>
          </Stack>
          <Typography
            variant="body2"
            sx={{
              color: "text.secondary",
              mb: 2,
            }}
          >
            If an AI change went wrong, undo the whole change here in one step.
          </Typography>
          <Stack spacing={1.5}>
            {changeSetsFailed ? (
              <SectionError
                message="Agent activity could not be loaded."
                retryLabel="Retry loading change sets"
                onRetry={() => void changeSetPages.refetch()}
              />
            ) : changeSets.length === 0 ? (
              <Alert severity="info">Nothing to undo.</Alert>
            ) : (
              changeSets.map((changeSet) => (
                <Paper
                  key={changeSet.id}
                  variant="outlined"
                  sx={{ p: 1.5, borderRadius: 2.5 }}
                >
                  <Stack spacing={1}>
                    <Stack
                      direction="row"
                      spacing={1}
                      sx={{
                        justifyContent: "space-between",
                        alignItems: "center",
                      }}
                    >
                      <Chip
                        label={changeSet.status.toLowerCase()}
                        size="small"
                        color={getChangeSetColor(changeSet.status)}
                        variant="outlined"
                      />
                      <Typography
                        variant="caption"
                        sx={{
                          color: "text.secondary",
                        }}
                      >
                        {new Date(changeSet.startedAt).toLocaleString()}
                      </Typography>
                    </Stack>
                    <Typography
                      variant="subtitle2"
                      sx={{
                        fontWeight: 700,
                      }}
                    >
                      {changeSet.summary}
                    </Typography>
                    <Typography
                      variant="caption"
                      sx={{
                        color: "text.secondary",
                      }}
                    >
                      {changeSet.changeRecords.length} change record(s) · scope{" "}
                      {changeSet.scopeType}
                    </Typography>
                    <Divider />
                    <Button
                      size="small"
                      variant="outlined"
                      startIcon={<RestoreIcon />}
                      disabled={
                        Boolean(changeSet.revertedAt) ||
                        changeSet.status === "FAILED" ||
                        revertChangeSet.isPending
                      }
                      onClick={() =>
                        runAction(
                          () => revertChangeSet.mutateAsync(changeSet.id),
                          "Change set reverted.",
                          "Failed to revert change set.",
                        )
                      }
                    >
                      {changeSet.revertedAt
                        ? "Already reverted"
                        : "Revert change set"}
                    </Button>
                  </Stack>
                </Paper>
              ))
            )}
            {changeSetPages.hasNextPage && (
              <Button
                size="small"
                disabled={changeSetPages.isFetchingNextPage}
                onClick={() => void changeSetPages.fetchNextPage()}
              >
                Load more change sets
              </Button>
            )}
          </Stack>
        </Paper>
      </Box>
    </Paper>
  );
}
