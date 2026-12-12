import type { EventPullRequest } from "./events.ts";
import type { ReviewThread, WorkflowRun } from "./github.ts";

// The gate contract (Book chapter 22, "Gates"). A gate decides one condition of a merge after the core's merge rule holds:
// the Reviewer approved the current head, and its checks passed. It reads only its input, does no input or output, and gives a result.
// The core turns each result into a step: it asks for the declared reads, waits, makes the validated action of a proposal, asks the
// owner, or goes on to the next gate. A gate never merges, and a gate cannot approve a head: the core decides both. A pack exports a
// gate module with a function decide(input) and imports only these types (Book chapter 2, "Layers").

// A read that a gate declares: the workflow_dispatch runs of a workflow file of the repository that the agent login started in the last
// 30 days, or the review threads of the pull request.
export type GateRead = Readonly<{ runs: string }> | Readonly<{ threads: true }>;

// The input of a gate: the issue, the base branch, the pull request at its head H with this pass's read of it (its title, body,
// labels, comments, and reviews), the Reviewer's approval of H, YADA's own command comments on the pull request, oldest first, the human
// gates of H that did not pass, the gate's settings, and the results of the reads that it declared: the runs of each workflow and the
// review threads, or the reason why they are unknown.
export type GateInput = Readonly<{
  repository: string; issue: number; baseBranch: string;
  pr: Readonly<{ number: number; url: string; head: string }>;
  read: EventPullRequest; review: string; commands: readonly GateCommand[]; open: readonly string[]; settings?: unknown;
  runs?: Readonly<Record<string, readonly WorkflowRun[] | Readonly<{ reason: string }>>>;
  threads?: readonly ReviewThread[] | Readonly<{ reason: string }>;
}>;

// One command comment of YADA on the pull request: its command key, its page, and its time.
export type GateCommand = Readonly<{ key: string; url: string; createdAt: string }>;

// An effect that a gate proposes: a @fix on the pull request with its command key and relay lines, or a dispatch of the gate's declared
// workflow on the base branch with its other inputs. YADA sets the label input to <dispatch ID> yada@<head>, posts the dispatch record, and waits for
// the run of each record before another dispatch (Book chapter 22, "Gates"). The shell performs the action that the core makes of it.
export type GateEffect =
  | Readonly<{ fix: Readonly<{ key: string; lines: readonly string[] }> }>
  | Readonly<{ dispatch: Readonly<{ inputs: Readonly<Record<string, string>> }> }>;

// A question of a gate for the owner. Its retry answer takes the effect of the result.
export type GateQuestion = Readonly<{ kind: "failed" | "rounds"; operationId: string; role: "Reviewer" | "Fixer"; resultUrl: string; reason: string; retryEffect: string }>;

// The pass of a gate: its approval for the first sentence of the notice of a human merge, its sentence after that first sentence, its
// paragraphs at the end of the notice, and the parts that it adds to the notice ID, so that a changed pass gets a new notice.
export type GatePass = Readonly<{ approval?: string; sentence?: string; paragraphs?: readonly (readonly string[])[]; id?: readonly string[] }>;

export type GateResult =
  | Readonly<{ reads: readonly GateRead[] }>
  | Readonly<{ waits: string; column?: "In work" | "Stuck" }>
  | Readonly<{ propose: GateEffect }>
  | Readonly<{ ask: GateQuestion; retry: GateEffect }>
  | Readonly<{ passes: GatePass }>;

// The workflow that a gate may dispatch: its file, and the input whose value YADA sets to <dispatch ID> yada@<head>. The run name must contain the complete label as separate words.
export type GateWorkflow = Readonly<{ file: string; labelInput: string }>;

// A gate of the project: its name, its settings, its declared workflow, and its decision.
export type Gate = Readonly<{ name: string; settings?: unknown; workflow?: GateWorkflow; decide: (input: GateInput) => unknown }>;

// The workflow files that a read or a dispatch can name.
export const workflowFile = /^[A-Za-z0-9_.-]+\.ya?ml$/;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const only = (value: Record<string, unknown>, keys: readonly string[]) => Object.keys(value).every((key) => keys.includes(key));
const text = (value: unknown) => typeof value === "string" && value !== "";
const lines = (value: unknown) => Array.isArray(value) && value.every((line) => typeof line === "string");

function validRead(value: unknown): value is GateRead {
  if (!isObject(value)) return false;
  if ("runs" in value) return only(value, ["runs"]) && typeof value.runs === "string" && workflowFile.test(value.runs);
  return only(value, ["threads"]) && value.threads === true;
}

function validEffect(value: unknown): value is GateEffect {
  if (!isObject(value) || Object.keys(value).length !== 1) return false;
  const { fix, dispatch } = value;
  if (fix !== undefined) return isObject(fix) && only(fix, ["key", "lines"]) && typeof fix.key === "string" && /^fix@\S+$/.test(fix.key) && lines(fix.lines);
  return isObject(dispatch) && only(dispatch, ["inputs"]) && isObject(dispatch.inputs) && Object.values(dispatch.inputs).every((input) => typeof input === "string");
}

function validQuestion(value: unknown): value is GateQuestion {
  return isObject(value) && only(value, ["kind", "operationId", "role", "resultUrl", "reason", "retryEffect"])
    && (value.kind === "failed" || value.kind === "rounds") && (value.role === "Reviewer" || value.role === "Fixer")
    && text(value.operationId) && text(value.resultUrl) && text(value.reason) && text(value.retryEffect);
}

function validPass(value: unknown): value is GatePass {
  return isObject(value) && only(value, ["approval", "sentence", "paragraphs", "id"])
    && (value.approval === undefined || text(value.approval)) && (value.sentence === undefined || text(value.sentence))
    && (value.paragraphs === undefined || (Array.isArray(value.paragraphs) && value.paragraphs.every(lines)))
    && (value.id === undefined || (Array.isArray(value.id) && value.id.every((part) => typeof part === "string" && /^[A-Za-z0-9._:@-]+$/.test(part))));
}

// The result of a gate when it has the shape of the contract, or null. The core fails closed on null.
export function gateResult(value: unknown): GateResult | null {
  if (!isObject(value)) return null;
  if ("reads" in value) return only(value, ["reads"]) && Array.isArray(value.reads) && value.reads.length > 0 && value.reads.every(validRead) ? value as GateResult : null;
  if ("waits" in value) {
    return only(value, ["waits", "column"]) && text(value.waits) && (value.column === undefined || value.column === "In work" || value.column === "Stuck")
      ? value as GateResult : null;
  }
  if ("propose" in value) return only(value, ["propose"]) && validEffect(value.propose) ? value as GateResult : null;
  if ("ask" in value) return only(value, ["ask", "retry"]) && validQuestion(value.ask) && validEffect(value.retry) ? value as GateResult : null;
  if ("passes" in value) return only(value, ["passes"]) && validPass(value.passes) ? value as GateResult : null;
  return null;
}
