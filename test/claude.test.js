import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyEvent, READ_ONLY_TOOLS } from "../src/claude.js";

test("classifyEvent turns assistant blocks into tool and text trace events", () => {
  const c = classifyEvent({
    type: "assistant", session_id: "s1",
    message: { content: [
      { type: "tool_use", name: "Read", input: { file_path: "/x/reviews/abc/ws/repo/a.js" } },
      { type: "text", text: "  looking  " },
      { type: "text", text: "   " },
    ] },
  });
  assert.equal(c.sessionId, "s1");
  assert.equal(c.result, null);
  assert.deepEqual(c.trace, [{ kind: "tool", msg: "Read repo/a.js" }, { kind: "text", msg: "looking" }]);
});

test("classifyEvent passes the result event through and ignores junk", () => {
  const r = { type: "result", structured_output: { a: 1 }, session_id: "s2" };
  assert.equal(classifyEvent(r).result, r);
  assert.deepEqual(classifyEvent(null).trace, []);
  assert.deepEqual(classifyEvent({ type: "system" }).trace, []);
});

test("read-only allowlist names exact commands, never a bare prefix", () => {
  for (const rule of READ_ONLY_TOOLS.filter((r) => r.startsWith("Bash("))) {
    assert.match(rule, /^Bash\([a-z]+( [a-z]+)?( \*|\*)?\)$/, rule);
    assert.doesNotMatch(rule, /^Bash\((ls|cat|wc|head|tail)\*\)$/, `${rule} would also admit lsof/catch`);
  }
  assert.ok(READ_ONLY_TOOLS.includes("Bash(ls)"));
});
