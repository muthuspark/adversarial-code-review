import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Emitter, shortPath, toolSummary } from "../src/emitter.js";

test("shortPath strips the workspace and session prefixes", () => {
  assert.equal(shortPath("/a/reviews/20261023-1/ws/repo/src/x.js"), "repo/src/x.js");
  assert.equal(shortPath("/a/reviews/20261023-1/context.md"), "context.md");
  assert.equal(shortPath("/home/me/workspace/git/other/y.js"), "/home/me/workspace/git/other/y.js");
  assert.equal(shortPath(undefined), "");
});

test("toolSummary describes each tool in one line", () => {
  assert.equal(toolSummary("Read", { file_path: "/r/reviews/s/ws/repo/a.js", offset: 10 }), "Read repo/a.js:10");
  assert.equal(toolSummary("Grep", { pattern: "foo", path: "/r/reviews/s/ws/repo" }), 'Grep "foo" in repo');
  assert.equal(toolSummary("Bash", { command: "git log -3" }), "$ git log -3");
  assert.equal(toolSummary("Agent", { description: "find callers" }), "Agent: find callers");
  assert.equal(toolSummary("StructuredOutput", {}), "Return structured result");
  assert.match(toolSummary("Other", { k: 1 }), /^Other \{"k":1\}$/);
});

test("Emitter writes trace.jsonl, forwards to the sink, and honours quiet", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "advreview-emit-"));
  const seen = [];
  const em = new Emitter(dir, (ev) => seen.push(ev), true);
  em.emit("tool", "Read x", "hunt", { tag: "hunt" });
  em.emit("ok", "done", "done", { cost: 1.5 });
  em.close();
  const lines = fs.readFileSync(path.join(dir, "trace.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines.length, 2);
  assert.equal(lines[0].kind, "tool");
  assert.equal(lines[0].phase, "hunt");
  assert.equal(lines[1].cost, 1.5);
  assert.match(lines[0].ts, /^\d\d:\d\d:\d\d$/);
  assert.deepEqual(seen.map((e) => e.msg), ["Read x", "done"]);
  fs.rmSync(dir, { recursive: true, force: true });
});
