import assert from "node:assert/strict";
import test from "node:test";
import { deepSeekModelBase } from "../src/models.ts";

test("DeepSeek model discovery uses the OpenAI-compatible endpoint", () => {
  // The Anthropic-compatible surface has no /models route, so both the
  // OpenAI-style and Anthropic-style DeepSeek base URLs list models from /v1.
  assert.equal(deepSeekModelBase("https://api.deepseek.com"), "https://api.deepseek.com/v1");
  assert.equal(
    deepSeekModelBase("https://api.deepseek.com/anthropic"),
    "https://api.deepseek.com/v1",
  );
  assert.equal(deepSeekModelBase("https://api.deepseek.com/v1"), "https://api.deepseek.com/v1");
  assert.equal(
    deepSeekModelBase("https://api.deepseek.com/anthropic/v1"),
    "https://api.deepseek.com/v1",
  );
  // Other hosts, lookalike hosts, and junk are not treated as DeepSeek.
  assert.equal(deepSeekModelBase("https://api.openai.com/v1"), null);
  assert.equal(deepSeekModelBase("https://api.deepseek.com.evil.test/v1"), null);
  assert.equal(deepSeekModelBase("not a url"), null);
});
