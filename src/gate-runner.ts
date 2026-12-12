import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Gate, GateInput } from "./gate.ts";
import type { GateSettings } from "./startup.ts";

// The declared gates of a project (declaredGates, Book chapter 22, "Gates"), one gate for each entry, in list order: the shell imports
// each gate's module from the project's pack, projects/<project>/<module>. The flow calls its decide function with the gate's input. A
// module that does not load, or that has no decide function, gives a gate that throws its reason, so that the flow fails closed for each
// merge that it gates. A gate module is reviewed project code that runs in YADA's process: the import is no isolation. The boundary rule
// gate-io keeps each gate module and its pack-local helpers free of input and output (Book chapter 2, "Layers").
export async function loadGates(projects: string, projectName: string, list: readonly GateSettings[], humanMerge = false): Promise<Gate[]> {
  const gates: Gate[] = [];
  for (const { name, module, settings, workflow } of list) {
    const own = { ...settings === undefined ? {} : { settings }, ...workflow === undefined ? {} : { workflow } };
    const failed = (reason: string): Gate => ({ name, ...own, decide: () => { throw new Error(reason); } });
    let loaded: Record<string, unknown>;
    try {
      loaded = await import(pathToFileURL(join(projects, projectName, module)).href) as Record<string, unknown>;
    } catch (error) {
      gates.push(failed(`its module ${module} did not load: ${error instanceof Error ? error.message : String(error)}`));
      continue;
    }
    // A pack can check constraints across its ordered declarations. Only literal true accepts them.
    if ("validSettings" in loaded) {
      try {
        if (typeof loaded.validSettings !== "function" || loaded.validSettings(list, humanMerge) !== true) {
          gates.push(failed(`invalid gate settings for ${name}`));
          continue;
        }
      } catch {
        gates.push(failed(`invalid gate settings for ${name}`));
        continue;
      }
    }
    const decide = loaded.decide;
    if (typeof decide !== "function") {
      gates.push(failed(`its module ${module} has no decide function`));
      continue;
    }
    gates.push({ name, ...own, decide: (input: GateInput) => (decide as (input: GateInput) => unknown)(input) });
  }
  return gates;
}
