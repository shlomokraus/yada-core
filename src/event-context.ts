// The event context of an agent's prompt (Book chapter 18): the exact text that the Paseo Hub put where `${{ paseo.context }}` stood.
// Dispatch does not use it yet.

export type EventName = "issue_comment" | "pull_request" | "pull_request_review";
// The issue or pull request of the event. `author` is the login of its author.
export type EventItem = Readonly<{
  type: "issue" | "pull_request";
  number: number | null;
  title: string | null;
  body: string | null;
  url: string | null;
  author: string | null;
}>;
// `deliveryId` is the GitHub node ID of the comment, review, or pull request that starts the run, and `receivedAt` its creation time.
export type EventInput = Readonly<{
  eventName: EventName;
  repository: string;
  item: EventItem | null;
  deliveryId: string;
  receivedAt: string;
}>;

// The keys of every object in Postgres jsonb order: fewer UTF-8 bytes first, then by their bytes. The Hub's context passed through jsonb.
export function jsonbOrder(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(jsonbOrder);
  if (value === null || typeof value !== "object") return value;
  const bytes = (key: string) => Buffer.from(key);
  return Object.fromEntries(Object.entries(value)
    .sort(([a], [b]) => bytes(a).length - bytes(b).length || Buffer.compare(bytes(a), bytes(b)))
    .map(([key, inner]) => [key, jsonbOrder(inner)]));
}

// The context as compact JSON with non-ASCII text unescaped. The received time gets milliseconds, as the Hub's had.
export function eventContext(input: EventInput): string {
  const { item } = input;
  return JSON.stringify(jsonbOrder({
    github: {
      delivery_id: input.deliveryId,
      event_name: input.eventName,
      repository: { full_name: input.repository },
      received_at: new Date(input.receivedAt).toISOString(),
      item: item === null ? null : { ...item, author: item.author === null ? null : { login: item.author } },
    },
  }));
}
