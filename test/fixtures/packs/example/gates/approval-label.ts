// An example gate of a pack (Book chapter 22, "Gates"): the pull request passes when it has the label of its settings. It
// imports only the types of the published gate contract, and decides from its input alone.
import type { GateInput, GateResult } from "../../../../../src/gate.ts";

export function decide(input: GateInput): GateResult {
  const settings = input.settings as Readonly<{ label?: unknown }> | undefined;
  const label = typeof settings?.label === "string" ? settings.label : "domain-approved";
  if (!input.read.labels.includes(label)) return { waits: `PR ${input.pr.url} at head ${input.pr.head} has no label ${label}.` };
  return { passes: { approval: `the label ${label} approved it`, paragraphs: [[`The label ${label} is on PR ${input.pr.url}.`]], id: [`label-${label}`] } };
}
