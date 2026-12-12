import assert from "node:assert/strict";
import test from "node:test";
import { uuidV5 } from "../src/request.ts";
import { createRequest } from "./agent-request.ts";

const target = { repository: "example/one", project: 7, owner: "alice", issue: 1 };
const scope = { id: "I_1", title: "A useful feature", body: "Make it work.\nKeep the scope small." };
const systemPrompt = "Common instructions\n\nProduct instructions";
const baseCommit = "0123456789abcdef0123456789abcdef01234567";
const request = () => createRequest(target, "Product", scope, systemPrompt, baseCommit);

test("the agent and its first message have version 5 UUIDs derived from the operation key", () => {
  assert.equal(uuidV5("6ba7b810-9dad-11d1-80b4-00c04fd430c8", "www.example.com"), "2ed6657d-e927-568b-95e1-2665a8aea6a2");
  const first = request();
  assert.equal(first.agentId, uuidV5("87ab7d6b-ac43-44fb-8624-1c2a72ee8a69", `agent:${first.operationId}`));
  assert.equal(first.clientMessageId, uuidV5("87ab7d6b-ac43-44fb-8624-1c2a72ee8a69", `message:${first.operationId}`));
  assert.match(first.agentId, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.notEqual(first.agentId, first.clientMessageId);
  assert.notEqual(createRequest(target, "Architect", scope, systemPrompt, baseCommit).agentId, first.agentId);
});

// A sub-issue's brief (Book chapter 22, "Briefs"): YADA's newest description of it, whatever another account wrote after it.
test("a sub-issue's own body is its newest body version by the agent login, with or without [bot], or its body without edits", async () => {
  const { ownedBody } = await import("../src/request.ts");
  const issue = {
    id: "I_11", title: "One / ST-1: Part 1", body: "Mallory's body",
    edits: [
      { editedAt: "2026-10-12T00:00:00Z", diff: "Mallory's body", editor: "mallory" },
      { editedAt: "2026-10-11T00:00:00Z", diff: "Revision 3", editor: "example-author[bot]" },
      { editedAt: "2026-10-10T00:00:00Z", diff: "Revision 2", editor: "example-author" },
    ],
  };
  assert.deepEqual(ownedBody(issue, "example-author"), { body: "Revision 3" });
  // In any order of the history.
  assert.deepEqual(ownedBody({ ...issue, edits: [...issue.edits].reverse() }, "example-author"), { body: "Revision 3" });
  // Nobody edited it: its body is YADA's, as created.
  assert.deepEqual(ownedBody({ ...issue, body: "Created", edits: [] }, "example-author"), { body: "Created" });
  // A history without a version by the agent login, or whose newest one GitHub deleted, gives no body.
  assert.deepEqual(ownedBody({ ...issue, edits: [issue.edits[0]] }, "example-author"), { reason: "The issue's edit history has no body version by example-author." });
  assert.deepEqual(ownedBody({ ...issue, edits: [{ ...issue.edits[1], diff: null }, issue.edits[2]] }, "example-author"),
    { reason: "The newest body version by example-author was deleted from the issue edit history." });
  // Once GitHub shows YADA's version, the next pass gives it (E-3).
  assert.deepEqual(ownedBody({ ...issue, edits: [issue.edits[0], issue.edits[2]] }, "example-author"), { body: "Revision 2" });
});

