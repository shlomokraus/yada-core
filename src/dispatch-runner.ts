
// How a runner treats the writes of its machine. send performs them. plan, in a dry run, performs only the reads and gives the
// machine a Planned input instead of each write's answer.
export type WriteMode = "send" | "plan";

