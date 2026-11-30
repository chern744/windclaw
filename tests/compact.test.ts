import assert from "node:assert/strict";
import test from "node:test";
import {
  buildHistory,
  contextLimitFromError,
  estimateHistoryTokens,
  isContextOverflowError,
  planCompaction,
} from "../src/compact.ts";
import type { ChatMessage, StoredSession } from "../src/types.ts";

function user(id: string, text: string): ChatMessage {
  return {
    id,
    role: "user",
    parts: [{ type: "text", text }],
    createdAt: 0,
  };
}

function assistant(id: string, text: string): ChatMessage {
  return {
    id,
    role: "assistant",
    parts: [{ type: "text", text }],
    createdAt: 0,
  };
}

function session(messages: ChatMessage[]): StoredSession {
  return { id: "abc1234567890abc", title: "Test", createdAt: 0, updatedAt: 0, messages };
}

test("estimateHistoryTokens grows with text and images", () => {
  const small = estimateHistoryTokens([user("u", "hello")]);
  const large = estimateHistoryTokens([user("u", "hello".repeat(1000))]);
  assert.ok(large > small);
  assert.ok(large > 1_000);

  const image: ChatMessage = {
    id: "i",
    role: "user",
    parts: [{ type: "image", mediaId: "abc.png", mime: "image/png" }],
    createdAt: 0,
  };
  assert.ok(estimateHistoryTokens([image]) >= 1_200);
  assert.ok(estimateHistoryTokens([user("u", "hello")], 3_500) > small);
});

test("buildHistory prepends the rolling summary and keeps the tail", () => {
  const messages = [user("u1", "first"), assistant("a1", "answer"), user("u2", "second")];

  const plain = buildHistory(session(messages));
  assert.deepEqual(
    plain.map((message) => message.id),
    ["u1", "a1", "u2"],
  );

  const compacted = buildHistory({
    ...session(messages),
    compaction: {
      summary: "The user asked about the workspace.",
      throughMessageId: "a1",
      createdAt: 123,
    },
  });
  assert.deepEqual(
    compacted.map((message) => message.id),
    ["context-summary", "u2"],
  );
  const first = compacted[0]!.parts[0]!;
  assert.equal(first.type, "text");
  if (first.type === "text") {
    assert.match(first.text, /The user asked about the workspace\./);
    assert.match(first.text, /Summary of the earlier conversation/);
  }
});

test("buildHistory ignores a compaction whose boundary is missing", () => {
  const messages = [user("u1", "first"), assistant("a1", "answer")];
  const history = buildHistory({
    ...session(messages),
    compaction: { summary: "gone", throughMessageId: "missing", createdAt: 1 },
  });
  assert.deepEqual(
    history.map((message) => message.id),
    ["u1", "a1"],
  );
});

test("planCompaction cuts at a user message and keeps tool pairs paired", () => {
  const messages = [
    user("u1", "a".repeat(4_000)),
    assistant("a1", "b".repeat(4_000)),
    user("u2", "c".repeat(4_000)),
    assistant("a2", "d".repeat(4_000)),
    user("u3", "e".repeat(50)),
  ];
  const plan = planCompaction(messages, 200);
  assert.ok(plan);
  assert.equal(plan.cutoff, 4);
  assert.equal(plan.throughMessageId, "a2");
  assert.deepEqual(
    plan.older.map((message) => message.id),
    ["u1", "a1", "u2", "a2"],
  );

  const later = planCompaction(messages, 200, 1);
  assert.ok(later);
  assert.equal(later.cutoff, 4);
  assert.deepEqual(
    later.older.map((message) => message.id),
    ["u2", "a2"],
  );
});

test("planCompaction declines when nothing can be summarized", () => {
  assert.equal(planCompaction([], 100), null);
  assert.equal(planCompaction([assistant("a1", "only assistant")], 100), null);
  assert.equal(planCompaction([user("u1", "only user")], 100), null);
  assert.equal(planCompaction([user("u1", "one"), user("u2", "two")], 1_000), null);
});

test("overflow errors are recognized and their limits parsed", () => {
  const cases: Array<[string, number | undefined]> = [
    ["This model's maximum context length is 65536 tokens.", 65536],
    ["prompt is too long: 213147 tokens > 200000 maximum", 200000],
    [
      "The input token count (1200000) exceeds the maximum number of tokens allowed (1048576).",
      1048576,
    ],
    ["the input length exceeds the context length", undefined],
    [
      "DeepSeek request failed (HTTP 413 Payload Too Large): Failed to buffer the request body: length limit exceeded",
      undefined,
    ],
    ["413 Request Entity Too Large", undefined],
  ];
  for (const [message, limit] of cases) {
    assert.equal(isContextOverflowError(message), true, message);
    assert.equal(contextLimitFromError(message), limit, message);
  }

  assert.equal(isContextOverflowError("429 rate limit exceeded"), false);
  assert.equal(isContextOverflowError("connect ECONNREFUSED 127.0.0.1:11434"), false);
  assert.equal(contextLimitFromError("no numbers here"), undefined);
});
