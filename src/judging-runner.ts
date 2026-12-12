
// Where the Decisions API is, and how the command waits before a retry.
export type DecisionsConnection = Readonly<{ url: string; fetch: typeof fetch; sleep: (ms: number) => Promise<void> }>;

