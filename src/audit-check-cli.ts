import { readFileSync } from "node:fs";
import { auditReport } from "./audit.ts";

// node src/audit-check-cli.ts <report.json>: the check of the Auditor's report (#295, Book chapter 23) with auditReport, the check that
// YADA uses after the run. It prints "report.json is valid." and exits with status 0, or prints the first fault and exits with status 1.
// The Auditor runs it from the check command of its first message.
const args = process.argv.slice(2);
if (args.length !== 1) {
  console.error("Usage: node src/audit-check-cli.ts <report.json>");
  process.exit(1);
}
let text: string;
try {
  text = readFileSync(args[0], "utf8");
} catch {
  console.error(`Cannot read ${args[0]}.`);
  process.exit(1);
}
const report = auditReport(text);
if (report instanceof Error) {
  console.error(`${report.message}.`);
  process.exitCode = 1;
} else console.log("report.json is valid.");
