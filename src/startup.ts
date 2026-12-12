import { isAbsolute } from "node:path";
import type { Role } from "./request.ts";

// The GitHub app of a role's agents, and the permissions of their token (Book chapter 17). Without permissions the token has all of
// the app installation's permissions.
export type RoleGitHub = Readonly<{ app: "author" | "reviewer"; permissions?: Readonly<Record<string, string>> }>;

// The Paseo agent that runs one role. A null model or mode leaves the choice to Paseo's default. thinkingOptionId, Paseo's
// effort level, is present only when the role sets one; without it Paseo uses the model's default. maxRuntime and idleTimeout, durations
// such as 15m, and github, the role's GitHub app, are present only when the role sets them.
export type RoleAgent = Readonly<{
  provider: string; model: string | null; modeId: string | null; thinkingOptionId?: string; maxRuntime?: string; idleTimeout?: string; github?: RoleGitHub;
}>;

// An issue's own choice for one role, from its card: a model, a thinking option, or both. Each replaces the role's configured value.
export type RoleChoice = Readonly<{ provider?: string; model?: string; thinkingOptionId?: string }>;
// The choices of an issue's card, for the roles that have one.
export type IssueAgents = Readonly<Partial<Record<Role, RoleChoice>>>;

// The role's agent for one issue: the configured agent with the issue's choices in place of its model and thinking option.
export function roleAgent(configured: RoleAgent, choice: RoleChoice | undefined, codexFullAccess = false): RoleAgent {
  return {
    ...configured,
    ...(choice?.provider && choice.provider !== configured.provider ? { provider: choice.provider, modeId: null, model: null, thinkingOptionId: undefined } : {}),
    ...(codexFullAccess && (choice?.provider ?? configured.provider) === "codex" ? { modeId: "full-access" } : {}),
    ...choice?.model === undefined ? {} : { model: choice.model },
    ...choice?.thinkingOptionId === undefined ? {} : { thinkingOptionId: choice.thinkingOptionId },
  };
}

// The settings of delivery after an approved single-task plan (#17 plan C-1). requiredChecks names the checks that a merge
// needs; reviewRounds limits the review rounds on one pull request. splits is present, and true, when the approval of a split plan
// delivers its tasks inside the issue. Without it an approved split plan ends at Approved. humanGateChecks, only with humanMerge,
// names the checks that pass only after a person acts: the notice of a human merge then needs every other check of the head to pass.
// mergeWhenClean, only with humanMerge, is the
// method with which YADA merges a head after that notice, once GitHub shows it CLEAN and each human gate passed.
export type DeliverySettings = Readonly<{
  requiredChecks: readonly string[]; reviewRounds: number; splits?: true;
  trustedRequiredChecks?: Readonly<Record<string, string>>; operatorGates?: true;
  bookPath?: string; documentChecks?: readonly string[]; documenterEnabled?: false; humanGateChecks?: readonly string[];
  mergeWhenClean?: "merge" | "squash"; gates?: readonly GateSettings[];
}>;
// One gate of dispatch.delivery.gates (Book chapter 22, "Gates"): its unique name, the path of its module in the project's pack,
// projects/<project>/gates/…, its settings, which its input holds, and the workflow that it may dispatch, with the input of YADA's label.
export type GateSettings = Readonly<{ name: string; module: string; settings?: unknown; workflow?: Readonly<{ file: string; labelInput: string }> }>;

// Only the project declares gates. Their order is part of the merge decision.
export function declaredGates(dispatch: DispatchConfiguration): readonly GateSettings[] {
  return dispatch.delivery?.gates ?? [];
}

// The roles of delivery, in the order in which the configuration checks their settings.
export const deliveryRoles = ["Worker", "Reviewer", "Fixer", "Documenter"] as const;
export type DeliveryRole = typeof deliveryRoles[number];

// A GitHub App that YADA mints tokens of: its app ID, the file of its private key, and its bot's login and user ID, which name the
// author of an agent's commits.
export type GitHubApp = Readonly<{ appId: number; keyFile: string; login: string; userId: number }>;
// The two apps of a project (Book chapter 17): author opens pull requests and makes YADA's own writes, and reviewer acts for the roles
// whose github setting names it.
export type GitHubApps = Readonly<{ author: GitHubApp; reviewer: GitHubApp }>;
// The one ordinary GitHub login of a project without GitHub Apps (Book chapter 17, "Login mode"): YADA and every agent act as login,
// with the token of the host's gh, and the agents' commits name name and email.
export type GitHubLogin = Readonly<{ login: string; name: string; email: string }>;

// Where and how a dispatched role runs. checkout is the local clone of the target repository.
// agentLogin is the GitHub login that publishes the roles' result comments.
// decisionsKeyFile is the absolute path of the file that holds the Decisions API key. The adapter checks the file itself.
// capacity is present only when the project configures it: the number of slots that running agents and uncertain operations
// may hold before a pass starts nothing. Without it the capacity is 1.
// tools is present only when the project lists them: the names of the commands that its agents need. Before each creation, hub mode finds
// each one on the host's PATH, and starts no agent while one is missing (Book chapter 21). tools requires githubApps or githubLogin.
// stack is present only when the project sets it: the marker of a worktree's stack and its stop command, which the archive stage runs
// (Book chapter 14).
// delivery is present only when the project configures it. Then roles also holds the four delivery roles. Without it an
// approved plan ends at Approved, and nothing of delivery runs.
// githubApps is present only when the project configures it. Then every agent gets its GitHub access from YADA: see agentEnvironment.
// githubLogin is present only when the project configures it instead of githubApps: then YADA and every agent act as that one login,
// and every agent's gh runs through YADA's guard (see loginEnvironment).
// hub is present, and true, only when the project sets it. Then its --dispatch pass does the Paseo Hub's job (Book chapter 21).
// humanMerge is present, and true, only when the project sets it, which needs hub mode: a person merges, and YADA posts a notice.
// approvalRule is present only when the project sets it, and hub mode requires it: the owner's standing approval rule, word for word,
// its time, and its link when the project gives one, which the flow's relay quotes (Book chapter 22).
// roles.Auditor and audit are present only when the project sets the Auditor role, which needs hub mode, a token with read permissions
// only, and audit.since (Book chapter 17).
export type DispatchConfiguration = Readonly<{
  checkout: string;
  baseBranch: string;
  agentLogin: string;
  decisionsKeyFile: string;
  roles: Readonly<{ Product: RoleAgent; Architect: RoleAgent; Auditor?: RoleAgent } & Partial<Record<DeliveryRole, RoleAgent>>>;
  capacity?: number;
  codexFullAccessIssues?: readonly number[];
  tools?: readonly string[];
  stack?: StackSettings;
  specApproval?: true;
  githubApps?: GitHubApps;
  githubLogin?: GitHubLogin;
  hub?: true;
  approvalRule?: ApprovalRule;
  humanMerge?: true;
  // The project's hooks (Book chapter 22, "Hooks"), present only when the project sets them: the commands that YADA runs when an issue
  // reaches a named state.
  hooks?: readonly HookSettings[];
  // The hours that a card stays in Done after the close of its issue, before the card archive stage archives it (Book chapter 8).
  doneCardHours?: number;
  audit?: AuditSettings;
  delivery?: DeliverySettings;
}>;

// One hook of dispatch.hooks (Book chapter 22, "Hooks"): its unique name, the event on which it runs, the command and its arguments,
// which YADA starts without a shell in its root directory, and the seconds after which YADA ends the command, 30 when the project does
// not set them. The flow runs the hooks on review-ready, and the timer the hooks on its three events (Book chapter 11, "Timer hooks").
export type HookEvent = "review-ready" | "timer-failing" | "timer-recovered" | "timer-stalled";
export type HookSettings = Readonly<{ name: string; on: HookEvent; run: readonly string[]; timeoutSeconds: number }>;
export const hookEvents: readonly HookEvent[] = ["review-ready", "timer-failing", "timer-recovered", "timer-stalled"];

// A worktree's stack: marker, a path relative to the worktree whose file shows that the worktree has a stack, and stop, the command and
// its arguments that stop it, run in the worktree.
export type StackSettings = Readonly<{ marker: string; stop: readonly string[] }>;

// The audit settings, present only with the Auditor role (#110 C-5): since, the ISO time from which hub mode audits the issues that
// it closes as completed, and yadaRepository, YADA's own repository, of the owner of github.repository, which gets the fixes of YADA's
// prompts, Book and code (#197 C-2).
export type AuditSettings = Readonly<{ since: string; yadaRepository: string }>;

// The owner's standing approval rule: its exact words, the ISO time when the owner decided it, and the link to that decision when the
// project gives one.
export type ApprovalRule = Readonly<{ words: string; at: string; url?: string }>;

// permittedWorkflows is present only when the project lists them: the names of the board's workflows that may be enabled. Without it
// only defaultWorkflows may be (#330 C-6). blockerRepositories is present only when the project lists them: the other repositories of
// the owner whose issues can block an issue of the board. The board read reads the blockers with a token for them (#335).
export type ProjectConfiguration = Readonly<{
  github: Readonly<{
    repository: string; project: number; boardOwner?: string; excludedProjectIds?: readonly string[]; permittedWorkflows?: readonly string[]; blockerRepositories?: readonly string[];
  }>;
  owner: string;
  answerLogin?: string;
  // Further logins that the owner's statement names as board writers, like the owner (#330 C-6). Only the owner answers questions.
  admitters: readonly string[];
  // null when the project has no dispatch settings. Such a project can only run without --dispatch.
  dispatch: DispatchConfiguration | null;
}>;

export type AcquireProjectLockState = Readonly<{
  phase: "Startup";
  checkpoint: "AcquireProjectLock";
  projectName: string;
}>;

export type LoadProjectState = Readonly<{
  phase: "Startup";
  checkpoint: "LoadProject";
  projectName: string;
}>;

export type ProjectLoadedState = Readonly<{
  phase: "Startup";
  checkpoint: "ProjectLoaded";
  projectName: string;
  configuration: ProjectConfiguration;
}>;

export type FailedState = Readonly<{
  phase: "Startup";
  checkpoint: "ProjectLockFailed" | "ProjectLoadFailed" | "BoardReadFailed";
  projectName: string;
  reason: string;
}>;

export type IdleState = Readonly<{ phase: "Idle"; projectName: string }>;

// An issue that the board admits: its card is in Planned, In work, AI review, Stuck, Blocked, or Waiting for domain review, whoever moved it and whenever. Its admission time
// and its first step come from YADA's admission record (Book chapter 22, "The admission record"). parent is its parent issue, or null.
// issueId is the issue's node ID, for comments on it. itemId and status identify the card and its Status in the board read. agents is
// present when the card chooses a model or a thinking option for a role.
export type AdmittedIssue = Readonly<{
  issue: number;
  parent: number | null;
  issueId: string;
  itemId: string;
  status: string;
  agents?: IssueAgents;
}>;

// board identifies the board and its Status field for card moves. done lists the issues whose card is in Done, in board order,
// admitted or not. Their agents are retired. The passes that are not in hub mode take the issues with their admission (I).
export type ReadyState<I extends AdmittedIssue = AdmittedIssue> = Readonly<{
  phase: "Ready"; projectName: string; issues: readonly I[]; board: BoardMetadata; done: readonly number[];
}>;

export type StartupState = AcquireProjectLockState | LoadProjectState | ProjectLoadedState | FailedState | IdleState | ReadyState;

export type StartupAction =
  | Readonly<{ type: "AcquireProjectLock"; projectName: string }>
  | Readonly<{ type: "ReadProjectConfig"; projectName: string }>
  | Readonly<{ type: "ReadBoard"; repository: string; project: number; boardOwner?: string; excludedProjectIds?: readonly string[] }>;

// One repository issue on the board. labels are its current labels, and labelChanges the label changes of its timeline in GitHub's order; each is null when GitHub has more
// than the read shows.
// state is the issue's state, with GitHub's stateReason, such as COMPLETED, and its closedAt, each null when GitHub gives none.
// issueId and itemId are the GraphQL node IDs of the issue and of its card on this board. subIssues are its native sub-issues and
// blockedBy the issues that natively block it, each with its state; each is null when GitHub has more than the read shows.
// fields holds the card's single-select values other than Status, by field name. It is present only when the card has one.
export type BoardItem = Readonly<{
  issue: number;
  issueId: string;
  itemId: string;
  state: "OPEN" | "CLOSED";
  stateReason: string | null;
  closedAt: string | null;
  status: string | null;
  labels: readonly string[] | null;
  labelChanges: readonly LabelChange[] | null;
  parent: number | null;
  subIssues: readonly SubIssue[] | null;
  blockedBy: readonly LinkedIssue[] | null;
  fields?: Readonly<Record<string, string>>;
}>;

// A label added to or removed from the issue at createdAt, by actor: the login with [bot] for an app, or null for a deleted account.
export type LabelChange = Readonly<{ label: string; added: boolean; actor: string | null; createdAt: string }>;

// An issue that a native relation names, with its state and GitHub's reason for it, such as COMPLETED or NOT_PLANNED, or null.
// repository is present only for an issue of another repository than the project's, in owner/name form (#335).
export type LinkedIssue = Readonly<{ number: number; state: "OPEN" | "CLOSED"; stateReason: string | null; repository?: string }>;
// A native sub-issue with its node ID, its author's login, null for a deleted account, and the first line of its body, which
// holds the marker of a child of a split plan.
// title is present when the read shows it.
export type SubIssue = LinkedIssue & Readonly<{ id: string; author: string | null; firstLine: string; title?: string }>;

// A workflow of the board, an automation of GitHub that can move cards, by its name and whether it is enabled.
export type BoardWorkflow = Readonly<{ name: string; enabled: boolean }>;
// The board's workflows that the read shows, and totalCount, the number that the board has.
export type BoardWorkflows = Readonly<{ totalCount: number; nodes: readonly BoardWorkflow[] }>;
// The workflows that may be enabled when the project lists none. GitHub's other workflows can move cards (#330 C-6).
export const defaultWorkflows: readonly string[] = ["Auto-add sub-issues to project"];

export type StatusOption = Readonly<{ id: string; name: string }>;
// The board's node ID and its single-select Status field. status is null when the board has no such field.
export type BoardMetadata = Readonly<{
  projectId: string;
  status: Readonly<{ fieldId: string; options: readonly StatusOption[] }> | null;
}>;

export type StartupInput =
  | Readonly<{ type: "ProjectLockAcquired" }>
  | Readonly<{ type: "ProjectLockFailed"; reason: string }>
  // localOverride is the text of projects/<name>/config.local.json: absent without the file, and null when the file cannot be read.
  | Readonly<{ type: "ProjectConfigRead"; contents: string; localOverride?: string | null }>
  // reason is present when config.json exists but cannot be read, or when config.local.json exists without it.
  | Readonly<{ type: "ProjectConfigReadFailed"; reason?: string }>
  | Readonly<{ type: "BoardRead"; items: readonly BoardItem[]; board: BoardMetadata; workflows: BoardWorkflows }>
  | Readonly<{ type: "BoardReadFailed"; reason: string }>;

export type Transition = Readonly<{
  state: StartupState;
  actions: readonly StartupAction[];
}>;

// The reason of a ProjectLockFailed when another run holds the lock. The timer counts a pass that ends with it as busy.
export const projectLockBusy = "Another Tracker run holds the project lock.";

// The Statuses of an admitted issue that YADA still works on.
export const unfinished = new Set<string | null>(["Planned", "In work", "AI review", "Stuck", "Blocked", "Waiting for domain review"]);

// The item IDs of the cards of a board read that get their deep facts (#391): each admitted card, each card whose parent is an admitted
// card, and the cards of the issues in extra, such as the audit candidates. A card that is not admitted costs nothing more.
export function deepCards(items: readonly BoardItem[], extra: readonly number[] = []): Set<string> {
  const admitted = new Set(items.filter((item) => unfinished.has(item.status)).map((item) => item.issue));
  return new Set(items.filter((item) => admitted.has(item.issue) || (item.parent !== null && admitted.has(item.parent)) || extra.includes(item.issue))
    .map((item) => item.itemId));
}

// A project name: a letter or digit, then letters, digits, underscores, or hyphens. It has no dot, so no project lock is a timer lock.
export const projectNamePattern = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

export function start(projectName: string): Transition {
  if (!projectNamePattern.test(projectName)) {
    return failed(
      projectName,
      "ProjectLoadFailed",
      "Project name must start with a letter or digit and contain only letters, digits, underscores, or hyphens.",
    );
  }

  return {
    state: { phase: "Startup", checkpoint: "AcquireProjectLock", projectName },
    actions: [{ type: "AcquireProjectLock", projectName }],
  };
}

export function step(state: StartupState, input: StartupInput): Transition {
  if (state.phase === "Startup" && state.checkpoint === "AcquireProjectLock") {
    if (input.type === "ProjectLockAcquired") {
      return {
        state: { phase: "Startup", checkpoint: "LoadProject", projectName: state.projectName },
        actions: [{ type: "ReadProjectConfig", projectName: state.projectName }],
      };
    }
    if (input.type === "ProjectLockFailed") {
      return failed(state.projectName, "ProjectLockFailed", `Cannot lock project "${state.projectName}": ${input.reason}`);
    }
  }

  if (state.phase === "Startup" && state.checkpoint === "LoadProject") {
    if (input.type === "ProjectConfigRead") {
      return loadConfiguration(state.projectName, input.contents, input.localOverride);
    }
    if (input.type === "ProjectConfigReadFailed") {
      return failed(state.projectName, "ProjectLoadFailed", input.reason ?? `Cannot read configuration for project "${state.projectName}".`);
    }
  }

  if (state.phase === "Startup" && state.checkpoint === "ProjectLoaded") {
    if (input.type === "BoardRead") {
      const problem = workflowProblem(state, input.workflows);
      if (problem) return failed(state.projectName, "ProjectLoadFailed", problem);
      return selectAdmittedIssues(state, input.items, input.board);
    }
    if (input.type === "BoardReadFailed") {
      return failed(state.projectName, "BoardReadFailed", `Cannot read the board for project "${state.projectName}": ${input.reason}`);
    }
  }

  const position = state.phase === "Startup" ? state.checkpoint : state.phase;
  throw new Error(`Startup cannot accept ${input.type} at ${position}.`);
}

function loadConfiguration(projectName: string, contents: string, localOverride?: string | null): Transition {
  let configuration: unknown;
  try {
    configuration = JSON.parse(contents);
  } catch {
    return failed(projectName, "ProjectLoadFailed", `Configuration for project "${projectName}" must be valid JSON.`);
  }

  const github = isObject(configuration) ? configuration.github : undefined;
  const repository = isObject(github) ? github.repository : undefined;
  if (typeof repository !== "string" || !/^[^/\s]+\/[^/\s]+$/.test(repository)) {
    return failed(projectName, "ProjectLoadFailed", `Configuration for project "${projectName}" needs github.repository in owner/repo form.`);
  }

  const project = isObject(github) ? github.project : undefined;
  if (typeof project !== "number" || !Number.isInteger(project) || project < 1) {
    return failed(projectName, "ProjectLoadFailed", `Configuration for project "${projectName}" needs github.project as a project number.`);
  }
  if (localOverride === null) return failed(projectName, "ProjectLoadFailed", `Cannot read projects/${projectName}/config.local.json.`);
  const local = localOverride === undefined ? { configuration } : applyLocalOverride(configuration, localOverride);
  if (typeof local === "string") {
    return failed(projectName, "ProjectLoadFailed", `Local configuration projects/${projectName}/config.local.json ${local}.`);
  }
  configuration = local.configuration;
  const localBoard = local.board;
  const excludedProjectIds = isObject(github) ? github.excludedProjectIds : undefined;
  if (excludedProjectIds !== undefined && (!Array.isArray(excludedProjectIds) || !excludedProjectIds.every((id) => typeof id === "string" && id !== ""))) {
    return failed(projectName, "ProjectLoadFailed", `Configuration for project "${projectName}" needs github.excludedProjectIds as a list of project IDs.`);
  }

  const owner = isObject(configuration) ? configuration.owner : undefined;
  if (typeof owner !== "string" || owner === "") {
    return failed(projectName, "ProjectLoadFailed", `Configuration for project "${projectName}" needs owner as a GitHub login.`);
  }
  const answerLogin = isObject(configuration) ? configuration.answerLogin : undefined;
  if (answerLogin !== undefined && (typeof answerLogin !== "string" || answerLogin === "")) {
    return failed(projectName, "ProjectLoadFailed", `Configuration for project "${projectName}" needs answerLogin as a GitHub login.`);
  }

  const listed = isObject(configuration) ? configuration.admitters ?? [] : [];
  if (!Array.isArray(listed) || !listed.every((login) => typeof login === "string" && login !== "")) {
    return failed(projectName, "ProjectLoadFailed", `Configuration for project "${projectName}" needs admitters as a list of GitHub logins.`);
  }
  const admitters: readonly string[] = listed;
  const statement = boardWritersProblem(isObject(github) ? github.boardWriters : undefined, owner, admitters);
  if (statement) return failed(projectName, "ProjectLoadFailed", `Configuration for project "${projectName}" needs ${statement}.`);
  const permittedWorkflows = isObject(github) ? github.permittedWorkflows : undefined;
  if (permittedWorkflows !== undefined && (!Array.isArray(permittedWorkflows) || !permittedWorkflows.every((name) => typeof name === "string" && name !== ""))) {
    return failed(projectName, "ProjectLoadFailed", `Configuration for project "${projectName}" needs github.permittedWorkflows as a list of workflow names.`);
  }

  const blockers = isObject(github) ? github.blockerRepositories ?? [] : [];
  const repositoryOwner = repository.split("/")[0];
  if (!Array.isArray(blockers) || new Set(blockers).size !== blockers.length || !blockers.every((name) => typeof name === "string"
    && /^[^/\s]+\/[^/\s]+$/.test(name) && name.split("/")[0] === repositoryOwner && name !== repository)) {
    return failed(projectName, "ProjectLoadFailed",
      `Configuration for project "${projectName}" needs github.blockerRepositories as a list of other repositories of the owner of github.repository in owner/repo form.`);
  }
  const blockerRepositories: readonly string[] = blockers;

  let dispatch: DispatchConfiguration | null = null;
  if (isObject(configuration) && configuration.dispatch !== undefined) {
    const settings = readDispatch(configuration.dispatch, repository.split("/")[0]);
    if (typeof settings === "string") {
      return failed(projectName, "ProjectLoadFailed", `Configuration for project "${projectName}" needs ${settings}.`);
    }
    dispatch = settings;
    const unset = dispatch.hooks?.find((hook) => hook.run.includes(settingsArgument));
    if (unset) {
      return failed(projectName, "ProjectLoadFailed",
        `Configuration for project "${projectName}" needs dispatch.hooks.${unset.name}.settings in projects/${projectName}/config.local.json for the argument ${settingsArgument}.`);
    }
    if (dispatch.delivery?.operatorGates && answerLogin === undefined) {
      return failed(projectName, "ProjectLoadFailed", `Configuration for project "${projectName}" needs answerLogin when dispatch.delivery.operatorGates is true.`);
    }
    if (dispatch.specApproval && answerLogin === undefined) {
      return failed(projectName, "ProjectLoadFailed", `Configuration for project "${projectName}" needs answerLogin when dispatch.specApproval is true.`);
    }
  }
  if (blockerRepositories.length > 0 && !dispatch?.githubApps && !dispatch?.githubLogin) {
    return failed(projectName, "ProjectLoadFailed",
      `Configuration for project "${projectName}" needs dispatch.githubApps or dispatch.githubLogin when github.blockerRepositories is set.`);
  }

  return {
    state: {
      phase: "Startup",
      checkpoint: "ProjectLoaded",
      projectName,
      configuration: { github: { repository, project, ...localBoard, ...excludedProjectIds === undefined ? {} : { excludedProjectIds },
        ...permittedWorkflows === undefined ? {} : { permittedWorkflows: permittedWorkflows as string[] },
        ...blockerRepositories.length === 0 ? {} : { blockerRepositories } }, owner,
        ...answerLogin === undefined ? {} : { answerLogin }, admitters, dispatch },
    },
    actions: [{ type: "ReadBoard", repository, project, ...localBoard, ...excludedProjectIds === undefined ? {} : { excludedProjectIds } }],
  };
}

// The argument of a hook's tracked run that the local override replaces with the path of the hook's settings file on this host.
export const settingsArgument = "{settings}";

const settingsPlace = `run with ${settingsArgument} only once, as the whole value of the one --settings after the program and the script`;

// The position of the settings argument in a hook's run, null for a run without it, or the problem. The settings path is data only:
// the argument must be the whole value after the one "--settings", at index 3 or later, so the program at 0 and the script at 1 stay
// fixed. Any other use of the text {settings}, also inside a longer argument, is a problem.
function settingsIndex(run: readonly unknown[]): number | null | string {
  const places = run.flatMap((part, index) => typeof part === "string" && part.includes(settingsArgument) ? [index] : []);
  if (places.length === 0) return null;
  const [index] = places;
  const flags = run.filter((part) => part === "--settings").length;
  if (places.length > 1 || run[index] !== settingsArgument || index < 3 || run[index - 1] !== "--settings" || flags !== 1) return settingsPlace;
  return index;
}

const hostKeys = "github.boardOwner with github.project, dispatch.checkout, dispatch.decisionsKeyFile, dispatch.githubApps.<app>.keyFile, and dispatch.hooks.<hook>.settings";

// The local override (Book chapter 3, "The local override"): the host settings of projects/<name>/config.local.json over the tracked
// policy. It may hold only the board and the host locations. Each value replaces the tracked value at its key, and no other key changes,
// so a host cannot change an identity, a gate, a policy, or a command. An app or a hook must exist in the tracked policy. Returns the
// merged configuration and the board, or the description of the first problem.
function applyLocalOverride(configuration: unknown, contents: string): { configuration: unknown; board?: { boardOwner: string; project: number } } | string {
  let value: unknown;
  try {
    value = JSON.parse(contents);
  } catch {
    return "must be valid JSON";
  }
  const only = (object: unknown, keys: readonly string[]): object is Record<string, unknown> => isObject(object) && Object.keys(object).every((key) => keys.includes(key));
  const onlyHostSettings = `must contain only host settings: ${hostKeys}`;
  if (!only(value, ["github", "dispatch"])) return onlyHostSettings;
  const path = (key: string, location: unknown): string | null => typeof location === "string" && isAbsolute(location) ? null : `needs ${key} as an absolute path`;
  let board: { boardOwner: string; project: number } | undefined;
  if (value.github !== undefined) {
    if (!only(value.github, ["boardOwner", "project"])) return onlyHostSettings;
    const { boardOwner, project } = value.github;
    if (typeof boardOwner !== "string" || !/^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/i.test(boardOwner)) {
      return "needs github.boardOwner as a GitHub organization login";
    }
    if (typeof project !== "number" || !Number.isInteger(project) || project < 1 || project > 2_147_483_647) {
      return "needs github.project as a valid project number";
    }
    board = { boardOwner, project };
  }
  if (value.dispatch === undefined) return { configuration, ...board ? { board } : {} };
  const local = value.dispatch;
  if (!only(local, ["checkout", "decisionsKeyFile", "githubApps", "hooks"])) return onlyHostSettings;
  const tracked = isObject(configuration) ? configuration.dispatch : undefined;
  if (!isObject(tracked)) return "needs dispatch in config.json for its dispatch settings";
  const dispatch: Record<string, unknown> = { ...tracked };
  for (const key of ["checkout", "decisionsKeyFile"] as const) {
    if (local[key] === undefined) continue;
    const problem = path(`dispatch.${key}`, local[key]);
    if (problem) return problem;
    dispatch[key] = local[key];
  }
  if (local.githubApps !== undefined) {
    if (!isObject(local.githubApps)) return onlyHostSettings;
    const trackedApps = isObject(tracked.githubApps) ? tracked.githubApps : {};
    const apps: Record<string, unknown> = { ...trackedApps };
    for (const [name, app] of Object.entries(local.githubApps)) {
      if (!isObject(trackedApps[name])) return `names dispatch.githubApps.${name}, which config.json does not have`;
      if (!only(app, ["keyFile"])) return onlyHostSettings;
      const problem = path(`dispatch.githubApps.${name}.keyFile`, app.keyFile);
      if (problem) return problem;
      apps[name] = { ...trackedApps[name] as Record<string, unknown>, keyFile: app.keyFile };
    }
    dispatch.githubApps = apps;
  }
  if (local.hooks !== undefined) {
    if (!isObject(local.hooks)) return onlyHostSettings;
    const trackedHooks = Array.isArray(tracked.hooks) ? tracked.hooks : [];
    let hooks: unknown[] = trackedHooks;
    for (const [name, settings] of Object.entries(local.hooks)) {
      const hook = trackedHooks.find((each) => isObject(each) && each.name === name) as Record<string, unknown> | undefined;
      if (!hook) return `names dispatch.hooks.${name}, which config.json does not have`;
      const index = Array.isArray(hook.run) ? settingsIndex(hook.run) : null;
      if (typeof index === "string") return `names dispatch.hooks.${name}, which needs its ${index}`;
      if (index === null) return `names dispatch.hooks.${name}, whose run has no ${settingsArgument} argument`;
      if (!only(settings, ["settings"])) return onlyHostSettings;
      const problem = path(`dispatch.hooks.${name}.settings`, settings.settings);
      if (problem) return problem;
      hooks = hooks.map((each) => each === hook ? { ...hook, run: (hook.run as unknown[]).map((part, at) => at === index ? settings.settings : part) } : each);
    }
    dispatch.hooks = hooks;
  }
  return { configuration: { ...configuration as Record<string, unknown>, dispatch }, ...board ? { board } : {} };
}

// The owner's statement of the board writers (#330 C-6): owner and admitters, the logins that may move cards into an admitted column,
// and date, the day of the statement. The statement must name exactly the configured owner and admitters, in any order. Returns the
// description of the first problem, or null. The statement does not enter the state.
function boardWritersProblem(value: unknown, owner: string, admitters: readonly string[]): string | null {
  const logins = (list: unknown): list is string[] => Array.isArray(list) && list.every((login) => typeof login === "string" && login !== "");
  if (!isObject(value) || typeof value.owner !== "string" || value.owner === "" || !logins(value.admitters)) {
    return "github.boardWriters as the owner's statement of the board writers";
  }
  const { date } = value;
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date)) || new Date(date).toISOString().slice(0, 10) !== date) {
    return "github.boardWriters.date as a real date such as 2026-10-31";
  }
  if (value.owner !== owner) return "github.boardWriters.owner equal to owner";
  const stated = new Set(value.admitters);
  if (stated.size !== value.admitters.length || stated.size !== new Set(admitters).size || !admitters.every((login) => stated.has(login))) {
    return "github.boardWriters.admitters equal to admitters";
  }
  return null;
}

// The reason why the board's workflows fail the project, or null: the read must show all of them, and each enabled one must be
// permitted (#330 C-6). A disabled workflow moves no card.
function workflowProblem(state: ProjectLoadedState, workflows: BoardWorkflows): string | null {
  const { projectName, configuration } = state;
  if (workflows.totalCount > workflows.nodes.length) {
    return `The board of project "${projectName}" has ${workflows.totalCount} workflows, more than the ${workflows.nodes.length} that the read shows.`;
  }
  const permitted = configuration.github.permittedWorkflows ?? defaultWorkflows;
  const outside = workflows.nodes.find((workflow) => workflow.enabled && !permitted.includes(workflow.name));
  if (outside) return `The board of project "${projectName}" has the enabled workflow "${outside.name}", which github.permittedWorkflows does not permit.`;
  return null;
}

// dispatch.hooks: a non-empty list of hooks, each with only name, on, run, and timeoutSeconds, or the description of the first invalid
// field. The loaded hooks have the default timeout of 30 seconds filled in.
function readHooks(value: unknown): HookSettings[] | string {
  if (!Array.isArray(value) || value.length === 0) return "dispatch.hooks as a non-empty list of hooks";
  const hooks: HookSettings[] = [];
  for (const [index, hook] of value.entries()) {
    const field = `dispatch.hooks[${index}]`;
    if (!isObject(hook) || !Object.keys(hook).every((key) => ["name", "on", "run", "timeoutSeconds"].includes(key))) {
      return `${field} as an object with only name, on, run, and timeoutSeconds`;
    }
    const { name, on, run, timeoutSeconds = 30 } = hook;
    if (typeof name !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(name)) return `${field}.name as lowercase letters, digits, and hyphens that start with a letter or a digit`;
    if (hooks.some((other) => other.name === name)) return `${field}.name as a name that no other hook of dispatch.hooks has`;
    if (!hookEvents.includes(on as HookEvent)) return `${field}.on as a known event: ${hookEvents.join(", ")}`;
    if (!Array.isArray(run) || run.length === 0 || !run.every((part) => typeof part === "string" && part !== "")) return `${field}.run as a non-empty list of non-empty strings`;
    if (typeof settingsIndex(run) === "string") return `${field}.${settingsPlace}`;
    if (!Number.isInteger(timeoutSeconds) || (timeoutSeconds as number) < 1 || (timeoutSeconds as number) > 300) return `${field}.timeoutSeconds as a whole number from 1 to 300`;
    hooks.push({ name, on: on as HookEvent, run: run as string[], timeoutSeconds: timeoutSeconds as number });
  }
  return hooks;
}

// The stack settings, or null: a relative marker path without empty, "." or ".." segments, and a stop command of non-empty strings.
function readStack(value: unknown): StackSettings | null {
  if (!isObject(value)) return null;
  const { marker, stop } = value;
  if (typeof marker !== "string" || isAbsolute(marker) || marker.split("/").some((part) => part === "" || part === "." || part === "..")) return null;
  if (!Array.isArray(stop) || stop.length === 0 || !stop.every((part) => typeof part === "string" && part !== "")) return null;
  return { marker, stop: stop as string[] };
}

// Returns the settings, or the description of the first invalid field.
function readDispatch(value: unknown, owner: string): DispatchConfiguration | string {
  const checkout = isObject(value) ? value.checkout : undefined;
  if (typeof checkout !== "string" || !isAbsolute(checkout)) return "dispatch.checkout as an absolute path";
  const baseBranch = isObject(value) ? value.baseBranch : undefined;
  // A leading hyphen would make git read the branch as an option.
  if (typeof baseBranch !== "string" || !/^[^-\s]\S*$/.test(baseBranch)) return "dispatch.baseBranch as a branch name";
  const agentLogin = isObject(value) ? value.agentLogin : undefined;
  if (typeof agentLogin !== "string" || agentLogin === "") return "dispatch.agentLogin as a GitHub login";
  const decisionsKeyFile = isObject(value) ? value.decisionsKeyFile : undefined;
  if (typeof decisionsKeyFile !== "string" || !isAbsolute(decisionsKeyFile)) return "dispatch.decisionsKeyFile as an absolute path";
  const roles = isObject(value) && isObject(value.roles) ? value.roles : {};
  const agents: Record<string, RoleAgent> = {};
  // With githubLogin every agent acts as that login: a role's github setting can name no app and no permissions.
  const loginMode = isObject(value) && value.githubLogin !== undefined;
  const readRole = (role: string): string | null => {
    const agent = isObject(roles[role]) ? roles[role] : {};
    if (typeof agent.provider !== "string" || agent.provider === "") return `dispatch.roles.${role}.provider as a Paseo provider`;
    for (const field of ["model", "modeId", "thinkingOptionId"]) {
      const option = agent[field];
      if (option !== undefined && (typeof option !== "string" || option === "")) {
        return `dispatch.roles.${role}.${field} as a non-empty string when present`;
      }
    }
    for (const field of ["maxRuntime", "idleTimeout"]) {
      const duration = agent[field];
      if (duration !== undefined && (typeof duration !== "string" || !/^[1-9]\d*[smh]$/.test(duration))) {
        return `dispatch.roles.${role}.${field} as a duration such as 15m or 3h when present`;
      }
    }
    if (loginMode && agent.github !== undefined && (!isObject(agent.github) || agent.github.app !== undefined || agent.github.permissions !== undefined)) {
      return `dispatch.roles.${role}.github without app and permissions when dispatch.githubLogin is set`;
    }
    const github = agent.github === undefined || loginMode ? undefined : readRoleGitHub(agent.github);
    if (typeof github === "string") return `dispatch.roles.${role}.${github}`;
    agents[role] = {
      provider: agent.provider, model: (agent.model as string | undefined) ?? null, modeId: (agent.modeId as string | undefined) ?? null,
      ...agent.thinkingOptionId === undefined ? {} : { thinkingOptionId: agent.thinkingOptionId as string },
      ...agent.maxRuntime === undefined ? {} : { maxRuntime: agent.maxRuntime as string },
      ...agent.idleTimeout === undefined ? {} : { idleTimeout: agent.idleTimeout as string },
      ...github === undefined ? {} : { github },
    };
    return null;
  };
  for (const role of ["Product", "Architect"]) {
    const problem = readRole(role);
    if (problem) return problem;
  }
  const capacity = isObject(value) ? value.capacity : undefined;
  if (capacity !== undefined && (typeof capacity !== "number" || !Number.isInteger(capacity) || capacity < 1)) return "dispatch.capacity as a whole number of 1 or more";
  const tools = isObject(value) ? value.tools : undefined;
  // A name, never a path: hub mode finds each command on the host's PATH (Book chapter 21).
  if (tools !== undefined && (!Array.isArray(tools) || !tools.every((name) => typeof name === "string" && /^[A-Za-z0-9_][A-Za-z0-9._+-]*$/.test(name)))) {
    return "dispatch.tools as a list of command names";
  }
  const stackValue = isObject(value) ? value.stack : undefined;
  const stack = stackValue === undefined ? undefined : readStack(stackValue);
  if (stack === null) return "dispatch.stack as a marker path in the worktree and a stop command";
  const specApproval = isObject(value) ? value.specApproval : undefined;
  if (specApproval !== undefined && typeof specApproval !== "boolean") return "dispatch.specApproval as true or false";
  const githubApps = isObject(value) && value.githubApps !== undefined ? readGitHubApps(value.githubApps) : null;
  if (typeof githubApps === "string") return githubApps;
  const githubLogin = loginMode ? readGitHubLogin((value as Record<string, unknown>).githubLogin) : null;
  if (typeof githubLogin === "string") return githubLogin;
  if (githubApps && githubLogin) return "dispatch.githubApps or dispatch.githubLogin, not both";
  // YADA's commands and the agents' results are this login's: in login mode it is the only one (Book chapter 17).
  if (githubLogin && agentLogin !== githubLogin.login) return "dispatch.agentLogin equal to dispatch.githubLogin.login";
  // Only the agent's environment gives the agent the host's PATH, on which hub mode found the tools (Book chapter 21).
  if (tools !== undefined && !githubApps && !githubLogin) return "dispatch.githubApps or dispatch.githubLogin when dispatch.tools is set";
  const hub = isObject(value) ? value.hub : undefined;
  if (hub !== undefined && typeof hub !== "boolean") return "dispatch.hub as true or false";
  if (hub && !githubApps && !githubLogin) return "dispatch.githubApps or dispatch.githubLogin when dispatch.hub is true";
  // The flow's commands start roles only as the author app's comments, and its labels count only as that app's (Book chapter 22).
  if (hub && githubApps && `${agentLogin}[bot]` !== githubApps.author.login) return "dispatch.agentLogin as the author app's login without [bot] when dispatch.hub is true";
  const rule = isObject(value) ? value.approvalRule : undefined;
  const approvalRule = rule === undefined ? undefined : readApprovalRule(rule);
  if (approvalRule === null) return "dispatch.approvalRule as the owner's words and an ISO time";
  if (approvalRule === "url") return "dispatch.approvalRule.url as an https URL when present";
  if (hub && !approvalRule) return "dispatch.approvalRule when dispatch.hub is true";
  // A person merges each pull request of hub mode's flow, and YADA posts a notice when the merge rule holds (Book chapter 22).
  const humanMerge = isObject(value) ? value.humanMerge : undefined;
  if (humanMerge !== undefined && typeof humanMerge !== "boolean") return "dispatch.humanMerge as true or false";
  if (humanMerge && !hub) return "dispatch.hub when dispatch.humanMerge is true";
  // The project's hooks. The event review-ready exists only with the human merge: it is the ready notice of a head.
  const hooksValue = isObject(value) ? value.hooks : undefined;
  const hooks = hooksValue === undefined ? undefined : readHooks(hooksValue);
  if (typeof hooks === "string") return hooks;
  if (hooks?.some((hook) => hook.on === "review-ready") && !humanMerge) return "dispatch.humanMerge when a hook of dispatch.hooks is on review-ready";
  // The Auditor is read-only (#110 C-5): its token has only read permissions, and a token without permissions would have all of the app's.
  const auditing = roles.Auditor !== undefined;
  const auditValue = isObject(value) ? value.audit : undefined;
  if (auditing) {
    const problem = readRole("Auditor");
    if (problem) return problem;
    // A login's token cannot be narrowed: in login mode YADA's gh guard refuses each write of the Auditor instead (Book chapter 17).
    const permissions = Object.values(agents.Auditor.github?.permissions ?? {});
    if (!githubLogin && (permissions.length === 0 || permissions.some((access) => access !== "read"))) {
      return "dispatch.roles.Auditor.github.permissions with read permissions only";
    }
    if (!hub) return "dispatch.hub when dispatch.roles.Auditor is set";
    if (!isObject(auditValue) || !isIsoTime(auditValue.since)) return "dispatch.audit.since as an ISO time when dispatch.roles.Auditor is set";
    const yadaRepository = auditValue.yadaRepository;
    if (typeof yadaRepository !== "string" || !/^[^/\s]+\/[^/\s]+$/.test(yadaRepository) || yadaRepository.split("/")[0] !== owner) {
      return "dispatch.audit.yadaRepository as a repository of the owner of github.repository when dispatch.roles.Auditor is set";
    }
  } else if (auditValue !== undefined) return "dispatch.roles.Auditor when dispatch.audit is set";
  const doneCardHours = isObject(value) ? value.doneCardHours : undefined;
  if (doneCardHours !== undefined && !(Number.isSafeInteger(doneCardHours) && (doneCardHours as number) > 0)) return "dispatch.doneCardHours as a positive integer of hours";
  // Without capacity the settings are exactly those of a project before capacity existed.
  const codexFullAccessIssues = isObject(value) ? value.codexFullAccessIssues : undefined;
  if (codexFullAccessIssues !== undefined && (!Array.isArray(codexFullAccessIssues) ||
      !codexFullAccessIssues.every(n => Number.isSafeInteger(n) && n > 0))) return "dispatch.codexFullAccessIssues as a list of positive issue numbers";
  const configured = {
    ...codexFullAccessIssues === undefined ? {} : { codexFullAccessIssues },
    checkout, baseBranch, agentLogin, decisionsKeyFile,
    roles: { Product: agents.Product, Architect: agents.Architect, ...auditing ? { Auditor: agents.Auditor } : {} }, ...capacity === undefined ? {} : { capacity },
    ...tools === undefined ? {} : { tools: tools as string[] }, ...stack === undefined ? {} : { stack },
    ...specApproval ? { specApproval: true as const } : {}, ...githubApps ? { githubApps } : {}, ...githubLogin ? { githubLogin } : {},
    ...hub ? { hub: true as const } : {},
    ...approvalRule ? { approvalRule } : {}, ...humanMerge ? { humanMerge: true as const } : {}, ...hooks === undefined ? {} : { hooks }, ...doneCardHours === undefined ? {} : { doneCardHours: doneCardHours as number }, ...auditing ? { audit: { since: (auditValue as Record<string, string>).since, yadaRepository: (auditValue as Record<string, string>).yadaRepository } } : {},
  };
  // Without delivery the settings are exactly those of a project before delivery existed.
  if (!isObject(value) || value.delivery === undefined) return configured;
  const delivery = value.delivery;
  const checks = isObject(delivery) ? delivery.requiredChecks : undefined;
  // The merge rule needs at least one check: an empty list would merge on the review alone (#98).
  if (!Array.isArray(checks) || checks.length === 0 || !checks.every((name) => typeof name === "string" && name !== "")) {
    return "dispatch.delivery.requiredChecks as a non-empty list of check names";
  }
  const trusted = isObject(delivery) ? delivery.trustedRequiredChecks : undefined;
  if (trusted !== undefined && (!isObject(trusted) || Object.entries(trusted).some(([name, slug]) =>
    name === "" || !checks.includes(name) || typeof slug !== "string" || slug === ""))) {
    return "dispatch.delivery.trustedRequiredChecks as check names from requiredChecks mapped to app slugs";
  }
  const rounds = isObject(delivery) && delivery.reviewRounds !== undefined ? delivery.reviewRounds : 3;
  if (typeof rounds !== "number" || !Number.isInteger(rounds) || rounds < 1) return "dispatch.delivery.reviewRounds as a whole number of 1 or more";
  const splits = isObject(delivery) && delivery.splits !== undefined ? delivery.splits : false;
  if (typeof splits !== "boolean") return "dispatch.delivery.splits as true or false";
  const operatorGates = isObject(delivery) && delivery.operatorGates !== undefined ? delivery.operatorGates : false;
  if (typeof operatorGates !== "boolean") return "dispatch.delivery.operatorGates as true or false";
  const configuredBookPath = isObject(delivery) ? delivery.bookPath : undefined;
  if (configuredBookPath !== undefined && (typeof configuredBookPath !== "string" || !/^(?!\/)(?!.*(?:^|\/)\.\.?\/)[A-Za-z0-9_/-]+\/$/.test(configuredBookPath))) {
    return "dispatch.delivery.bookPath as a relative directory ending in /";
  }
  const documenterEnabled = isObject(delivery) ? delivery.documenterEnabled : undefined;
  if (documenterEnabled !== undefined && typeof documenterEnabled !== "boolean") return "dispatch.delivery.documenterEnabled as true or false";
  const documentChecks = isObject(delivery) ? delivery.documentChecks : undefined;
  if (documentChecks !== undefined && (!Array.isArray(documentChecks) || documentChecks.length === 0
    || !documentChecks.every((name) => typeof name === "string" && name !== ""))) {
    return "dispatch.delivery.documentChecks as a non-empty list of check names";
  }
  // The checks that pass only after a person acts, such as an owner's approval (Book chapter 22, "The human merge").
  const humanGateChecks = isObject(delivery) ? delivery.humanGateChecks : undefined;
  if (humanGateChecks !== undefined && (!Array.isArray(humanGateChecks) || humanGateChecks.length === 0
    || !humanGateChecks.every((name) => typeof name === "string" && name !== "") || new Set(humanGateChecks).size !== humanGateChecks.length)) {
    return "dispatch.delivery.humanGateChecks as a non-empty list of check names";
  }
  if (humanGateChecks !== undefined && !humanMerge) return "dispatch.humanMerge when dispatch.delivery.humanGateChecks is set";
  // Never ignore a misspelled or retired gate declaration.
  const deliveryKeys = ["requiredChecks", "reviewRounds", "splits", "trustedRequiredChecks", "operatorGates", "bookPath",
    "documentChecks", "documenterEnabled", "humanGateChecks", "mergeWhenClean", "gates"] satisfies (keyof DeliverySettings)[];
  const unknown = Object.keys(delivery as object).find((key) => !(deliveryKeys as readonly string[]).includes(key));
  if (unknown !== undefined) return `dispatch.delivery without unsupported key "${unknown}"`;
  // The merge of a clean pull request after the notice of a human merge, with this method (Book chapter 22, "The merge of a clean pull
  // request").
  const mergeWhenClean = isObject(delivery) ? delivery.mergeWhenClean : undefined;
  if (mergeWhenClean !== undefined && mergeWhenClean !== "merge" && mergeWhenClean !== "squash") return 'dispatch.delivery.mergeWhenClean as "merge" or "squash"';
  if (mergeWhenClean !== undefined && !humanMerge) return "dispatch.humanMerge when dispatch.delivery.mergeWhenClean is set";
  // The gates of the project's pack, which hold each notice and each merge until they pass (Book chapter 22, "Gates").
  const gates = isObject(delivery) ? delivery.gates : undefined;
  if (gates !== undefined && !validGates(gates)) {
    return "dispatch.delivery.gates as a non-empty list of gates, each with only a unique name of lowercase letters, digits, and hyphens, a module path under gates/ in the project's pack that ends in .ts, optional settings, and an optional workflow with its file and its label input";
  }
  // The delivery roles are checked after Architect, and only when delivery is configured.
  for (const role of deliveryRoles) {
    const problem = readRole(role);
    if (problem) return problem;
  }
  const { Worker, Reviewer, Fixer, Documenter } = agents;
  return {
    ...configured, roles: { ...configured.roles, Worker, Reviewer, Fixer, Documenter },
    delivery: { requiredChecks: checks, reviewRounds: rounds, ...splits ? { splits } : {},
      ...trusted === undefined ? {} : { trustedRequiredChecks: trusted }, ...operatorGates ? { operatorGates } : {},
      ...configuredBookPath === undefined ? {} : { bookPath: configuredBookPath as string },
      ...documentChecks === undefined ? {} : { documentChecks: documentChecks as string[] },
      ...documenterEnabled === false ? { documenterEnabled: false as const } : {},
      ...humanGateChecks === undefined ? {} : { humanGateChecks: humanGateChecks as string[] },
      ...mergeWhenClean === undefined ? {} : { mergeWhenClean },
      ...gates === undefined ? {} : { gates: gates as GateSettings[] } },
  };
}

// dispatch.delivery.gates: a non-empty list of gates with only a name, a module, settings, and a workflow. The names are unique. A module is a relative path under gates/ of the pack without empty, "." or ".."
// segments, of letters, digits, "_", and "-", that ends in .ts. A workflow has only a workflow file name and a label input.
function validGates(value: unknown): value is GateSettings[] {
  if (!Array.isArray(value) || value.length === 0) return false;
  const names = new Set<string>();
  for (const gate of value) {
    if (!isObject(gate) || !Object.keys(gate).every((key) => ["name", "module", "settings", "workflow"].includes(key))) return false;
    const { name, module, workflow } = gate;
    if (typeof name !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(name) || names.has(name)) return false;
    if (typeof module !== "string" || !/^gates(\/[A-Za-z0-9_-]+)+\.ts$/.test(module)) return false;
    if (workflow !== undefined && !(isObject(workflow) && Object.keys(workflow).every((key) => ["file", "labelInput"].includes(key))
      && typeof workflow.file === "string" && /^[A-Za-z0-9_.-]+\.ya?ml$/.test(workflow.file) && typeof workflow.labelInput === "string" && workflow.labelInput !== "")) return false;
    names.add(name);
  }
  return true;
}

// An issue is admitted when its card is in Planned, In work, AI review, Stuck, Blocked, or Waiting for domain review. YADA does not read who moved the card, or when: the
// owner's statement of the board writers names who can (#330 C-6).
function selectAdmittedIssues(state: ProjectLoadedState, items: readonly BoardItem[], board: BoardMetadata): Transition {
  const { projectName } = state;
  const issues = items.filter((item) => unfinished.has(item.status)).map((item): AdmittedIssue => ({
    issue: item.issue, parent: item.parent, issueId: item.issueId, itemId: item.itemId, status: item.status!, ...agentChoices(item.fields),
  }));
  return {
    state: issues.length > 0 ? { phase: "Ready", projectName, issues, board, done: doneIssues(items) } : { phase: "Idle", projectName },
    actions: [],
  };
}

// The labels that choose an issue's route, sorted.
export const routeLabels: readonly string[] = ["bug", "quickfix", "skip-architect", "skip-pm"];

// The issues whose card is in Done, whoever moved them, in board order. An issue without a Status is not Done. Ready keeps them for
// the archive stage, and an Idle --dispatch pass derives them from the same board read (chapter 14).
export function doneIssues(items: readonly BoardItem[]): number[] {
  return items.filter((item) => item.status === "Done").map((item) => item.issue);
}

// The roles whose card fields "<Role> model" and "<Role> effort" choose a model and a thinking option. Other fields do not count.
const choosingRoles: readonly Role[] = ["Product", "Architect", ...deliveryRoles];

function agentChoices(fields: BoardItem["fields"]): { agents?: IssueAgents } {
  const agents: Partial<Record<Role, RoleChoice>> = {};
  for (const role of choosingRoles) {
    const provider = fields?.[`${role} provider`] ?? fields?.["Issue provider"];
    const inheritsIssueModel = !fields?.[`${role} provider`] || provider === fields?.["Issue provider"];
    const model = fields?.[`${role} model`] ?? (inheritsIssueModel ? fields?.["Issue model"] : undefined);
    const thinkingOptionId = fields?.[`${role} effort`] ?? (inheritsIssueModel ? fields?.["Issue effort"] : undefined);
    if (provider !== undefined || model !== undefined || thinkingOptionId !== undefined) {
      agents[role] = { ...provider === undefined ? {} : { provider }, ...model === undefined ? {} : { model }, ...thinkingOptionId === undefined ? {} : { thinkingOptionId } };
    }
  }
  return Object.keys(agents).length > 0 ? { agents } : {};
}

// The first step of an admitted issue, and whether it skips the Architect after its Product chain, or the reason why its request fails.
export type FirstStep = Readonly<{ step: "Product" | "Architect" | "Worker"; skipsArchitect?: true; reason?: string }>;

// Product runs first unless the issue is a bug, a quickfix, a subissue, or labelled skip-pm. The Architect follows unless the issue is a
// bug, a quickfix, or labelled skip-architect: then the Worker starts where the Architect would, at once when Product is skipped too. Skipping the Architect
// needs delivery, which hub mode always has; without it the request fails and never falls back to the Architect. labels are the route
// labels of the admission record, or null when unknown.
export function firstStep(
  facts: Readonly<{ repository: string; issue: number; parent: number | null; labels: readonly string[] | null }>, delivery: boolean, projectName: string,
): FirstStep {
  const { labels } = facts;
  if (labels === null) {
    return {
      step: "Product",
      reason: `Issue ${facts.repository}#${facts.issue} has more than 50 labels or more than 100 label changes. Its labels at the admission are unknown.`,
    };
  }
  // bug means a defect and quickfix a small change. Both give the Worker route.
  const label = ["skip-architect", "bug", "quickfix"].find((name) => labels.includes(name));
  const skipsProduct = facts.parent !== null || labels.includes("bug") || labels.includes("quickfix") || labels.includes("skip-pm");
  if (label === undefined) return { step: skipsProduct ? "Architect" : "Product" };
  const step = skipsProduct ? "Worker" : "Product";
  if (!delivery) return { step, reason: `The label ${label} needs dispatch.delivery in project "${projectName}".` };
  return skipsProduct ? { step } : { step, skipsArchitect: true };
}

// The approval rule: non-empty words, an ISO time with its date, time, and zone, such as 2026-10-20T09:00:00Z, and optionally the https
// URL of the owner's decision. null when the words or the time are invalid, and "url" when only the URL is. Other fields are ignored.
// An ISO time with a date, a time, and a zone, such as 2026-10-20T09:00:00Z, that is a real time.
function isIsoTime(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.test(value) && !Number.isNaN(Date.parse(value));
}

function readApprovalRule(value: unknown): ApprovalRule | null | "url" {
  const words = isObject(value) ? value.words : undefined;
  const at = isObject(value) ? value.at : undefined;
  if (typeof words !== "string" || words.trim() === "") return null;
  if (!isIsoTime(at)) return null;
  const url = isObject(value) ? value.url : undefined;
  if (url === undefined) return { words, at };
  if (typeof url !== "string" || !/^https:\/\/\S+$/.test(url) || !URL.canParse(url)) return "url";
  return { words, at, url };
}

// A role's github setting, or the description of its first invalid field. Other fields are ignored.
function readRoleGitHub(value: unknown): RoleGitHub | string {
  const app = isObject(value) ? value.app : undefined;
  if (app !== "author" && app !== "reviewer") return "github.app as author or reviewer";
  const permissions = isObject(value) ? value.permissions : undefined;
  if (permissions === undefined) return { app };
  if (!isObject(permissions) || Object.entries(permissions).some(([name, level]) => name === "" || (level !== "read" && level !== "write"))) {
    return "github.permissions as permission names mapped to read or write when present";
  }
  return { app, permissions: permissions as Record<string, string> };
}

// The project's login, or the description of the first invalid field. Other fields are ignored. login is a user's login, never an
// app's [bot]; email has one @ and no space.
function readGitHubLogin(value: unknown): GitHubLogin | string {
  const field = "dispatch.githubLogin";
  const { login, name, email } = isObject(value) ? value : {};
  if (typeof login !== "string" || !/^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/.test(login)) return `${field}.login as a GitHub user login`;
  if (typeof name !== "string" || name.trim() === "") return `${field}.name as the commit author's name`;
  if (typeof email !== "string" || !/^[^@\s]+@[^@\s]+$/.test(email)) return `${field}.email as the commit author's email address`;
  return { login, name, email };
}

// The author and the reviewer app, or the description of the first invalid field. Other fields are ignored.
function readGitHubApps(value: unknown): GitHubApps | string {
  const apps: Record<string, GitHubApp> = {};
  const whole = (number: unknown): number is number => typeof number === "number" && Number.isInteger(number) && number >= 1;
  for (const name of ["author", "reviewer"]) {
    const app = isObject(value) && isObject(value[name]) ? value[name] : {};
    const field = `dispatch.githubApps.${name}`;
    if (!whole(app.appId)) return `${field}.appId as a whole number of 1 or more`;
    if (typeof app.keyFile !== "string" || !isAbsolute(app.keyFile)) return `${field}.keyFile as an absolute path`;
    if (typeof app.login !== "string" || !/^\S+\[bot\]$/.test(app.login)) return `${field}.login as a GitHub App bot login ending in [bot]`;
    if (!whole(app.userId)) return `${field}.userId as a whole number of 1 or more`;
    apps[name] = { appId: app.appId, keyFile: app.keyFile, login: app.login, userId: app.userId };
  }
  return { author: apps.author, reviewer: apps.reviewer };
}

function failed(projectName: string, checkpoint: FailedState["checkpoint"], reason: string): Transition {
  return {
    state: { phase: "Startup", checkpoint, projectName, reason },
    actions: [],
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
