import { test } from "node:test";
import assert from "node:assert/strict";
import { diffStats, renderDiffStats, isTestPath } from "../src/diffstat.js";

const DIFF = `diff --git a/src/main/App.java b/src/main/App.java
index 1111111..2222222 100644
--- a/src/main/App.java
+++ b/src/main/App.java
@@ -1,3 +1,4 @@
 keep
-old
+new
+added
diff --git a/src/test/AppTest.java b/src/test/AppTest.java
index 3333333..4444444 100644
--- a/src/test/AppTest.java
+++ b/src/test/AppTest.java
@@ -1,2 +1,1 @@
-assertEquals(1, x);
 ok
diff --git a/src/test/NewTest.java b/src/test/NewTest.java
new file mode 100644
index 0000000..5555555
--- /dev/null
+++ b/src/test/NewTest.java
@@ -0,0 +1,2 @@
+a
+b
diff --git a/docs/old.md b/docs/old.md
deleted file mode 100644
index 6666666..0000000
--- a/docs/old.md
+++ /dev/null
@@ -1,1 +0,0 @@
-gone
diff --git a/lib/a.js b/lib/b.js
similarity index 90%
rename from lib/a.js
rename to lib/b.js
index 7777777..8888888 100644
--- a/lib/a.js
+++ b/lib/b.js
@@ -1 +1 @@
-x
+y
`;

test("diffStats counts files, lines, statuses and test files", () => {
  const s = diffStats(DIFF);
  assert.equal(s.files.length, 5);
  assert.deepEqual(s.files.map((f) => f.status), ["modified", "modified", "added", "deleted", "renamed"]);
  assert.equal(s.totals.added, 2 + 0 + 2 + 0 + 1);
  assert.equal(s.totals.removed, 1 + 1 + 0 + 1 + 1);
  assert.equal(s.totals.new_files, 1);
  assert.equal(s.totals.deleted_files, 1);
  assert.equal(s.totals.renamed_files, 1);
  assert.equal(s.totals.test_files, 2);
  assert.equal(s.totals.new_test_files, 1);
  assert.deepEqual(s.totals.existing_tests_touched, ["src/test/AppTest.java (modified, +0 -1)"]);
});

test("renderDiffStats names touched existing tests and deleted files", () => {
  const lines = renderDiffStats(diffStats(DIFF)).join("\n");
  assert.match(lines, /5 files, \+5 -4 lines; 1 new, 1 deleted, 1 renamed/);
  assert.match(lines, /Existing test files modified or deleted: `src\/test\/AppTest.java \(modified, \+0 -1\)`/);
  assert.match(lines, /Deleted non-test files: `docs\/old.md`/);
  const none = renderDiffStats(diffStats("")).join("\n");
  assert.match(none, /0 files/);
  assert.match(none, /No existing test file was modified or deleted/);
});

test("isTestPath recognises common layouts and rejects source paths", () => {
  for (const p of ["src/test/java/X.java", "tests/unit/a.py", "a/__tests__/b.js", "foo.test.js", "foo.spec.ts", "test_foo.py", "FooTest.java", "FooSpec.scala", "src/test/resources/golden/x.sql"]) {
    assert.ok(isTestPath(p), p);
  }
  for (const p of ["src/main/java/X.java", "lib/attest.js", "docs/testing.md", "contest/x.js"]) {
    assert.ok(!isTestPath(p), p);
  }
});
