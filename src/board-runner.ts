import { projectColumns, startCardArchive, stepCardArchive, stepColumns } from "./board.ts";
import type {
  CardArchiveAction, CardArchiveFacts, CardArchiveInput, CardArchiveReport, CardArchiveState, CardPosition, ProjectionAction, ProjectionInput, ProjectionState,
} from "./board.ts";
import type { WriteMode } from "./dispatch-runner.ts";
import { archiveCard, moveCard, readCard } from "./github.ts";
import type { GitHubConnection } from "./github.ts";
import { openPaseo } from "./paseo.ts";
import type { PaseoOptions, PaseoSession } from "./paseo.ts";
import type { BoardMetadata } from "./startup.ts";

// Runs the board projection over the given positions: the issues of a pass, or the cards of hub mode's flow (Book chapter 22).
export async function runColumns(
  board: BoardMetadata, positions: readonly CardPosition[], repository: string, github: GitHubConnection, mode: WriteMode = "send",
  excludedProjectIds: readonly string[] = [],
): Promise<ProjectionState> {
  let { state, actions } = projectColumns({ board, positions });
  while (actions.length > 0) {
    const [action, ...rest] = actions;
    const next = stepColumns(state, await perform(action));
    state = next.state;
    actions = [...rest, ...next.actions];
  }
  return state;

  async function perform(action: ProjectionAction): Promise<ProjectionInput> {
    const reason = (error: unknown) => error instanceof Error ? error.message : String(error);
    switch (action.type) {
      case "ReadCard":
        try {
          return { type: "CardRead", issue: action.issue, card: await readCard(github, repository, action.issue, action.projectId, excludedProjectIds) };
        } catch (error) {
          return { type: "CardReadFailed", issue: action.issue, reason: reason(error) };
        }
      case "MoveCard":
        if (mode === "plan") return { type: "MovePlanned", issue: action.issue };
        try {
          await moveCard(github, action.move);
          return { type: "CardMoved", issue: action.issue };
        } catch (error) {
          return { type: "CardMoveFailed", issue: action.issue, reason: reason(error) };
        }
    }
  }
}

// Runs the card archive stage (Book chapter 8) under the project lock, after the archive stage of hub mode, with its own Paseo
// session. The session opens only when a card passes the conditions of the board read, and lives for the stage only. In a dry run, each
// archive is planned instead of sent, and the read-only guard would block it anyway.
export async function archiveCards(
  facts: CardArchiveFacts, paseo: PaseoOptions, github: GitHubConnection, mode: WriteMode = "send", excludedProjectIds: readonly string[] = [],
): Promise<CardArchiveState> {
  let session: Promise<PaseoSession> | null = null;
  const connect = () => session ??= openPaseo(paseo);
  let { state, actions } = startCardArchive(facts);
  try {
    while (actions.length > 0) {
      const [action, ...rest] = actions;
      const next = stepCardArchive(state, await perform(action));
      state = next.state;
      actions = [...rest, ...next.actions];
    }
    return state;
  } finally {
    if (session) await (session as Promise<PaseoSession>).then((open) => open.close(), () => {});
  }

  async function perform(action: CardArchiveAction): Promise<CardArchiveInput> {
    const reason = (error: unknown) => error instanceof Error ? error.message : String(error);
    switch (action.type) {
      case "ListProjectAgents":
        try {
          return { type: "ProjectAgentsListed", agents: await (await connect()).listAgents(action.labels) };
        } catch (error) {
          return { type: "ProjectAgentsListFailed", reason: reason(error) };
        }
      case "ListWorkspaces":
        try {
          return { type: "WorkspacesListed", workspaces: await (await connect()).listWorkspaces() };
        } catch (error) {
          return { type: "WorkspacesListFailed", reason: reason(error) };
        }
      case "ReadCard":
        try {
          return { type: "CardRead", issue: action.issue, card: await readCard(github, facts.repository, action.issue, action.projectId, excludedProjectIds) };
        } catch (error) {
          return { type: "CardReadFailed", issue: action.issue, reason: reason(error) };
        }
      case "ArchiveCard":
        if (mode === "plan") return { type: "ArchivePlanned", issue: action.issue };
        try {
          await archiveCard(github, action.card);
          return { type: "CardArchived", issue: action.issue };
        } catch (error) {
          return { type: "CardArchiveFailed", issue: action.issue, reason: reason(error) };
        }
    }
  }
}

// The printed state with the stage's results and its reason, when it has either. A stage that did not run adds nothing.
export function reportCardArchive<T extends object>(project: T, state: CardArchiveState | null): T & Readonly<{ cardArchive?: CardArchiveReport }> {
  if (state === null || state.checkpoint !== "Done" || (state.results.length === 0 && state.reason === null)) return project;
  return { ...project, cardArchive: { results: state.results, ...state.reason === null ? {} : { reason: state.reason } } };
}
