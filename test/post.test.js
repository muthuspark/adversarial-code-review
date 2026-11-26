import { test } from "node:test";
import assert from "node:assert/strict";
import { isPositionRejection, prForFinding } from "../src/post.js";

test("only a 422 position rejection allows the general-comment fallback", () => {
  assert.ok(isPositionRejection("gh: Validation Failed (HTTP 422)"));
  assert.ok(isPositionRejection('{"message":"Unprocessable Entity","errors":[{"field":"pull_request_review_thread.line"}]}'));
  assert.ok(!isPositionRejection("gh: Bad credentials (HTTP 401)"));
  assert.ok(!isPositionRejection("gh: Not Found (HTTP 404)"));
  assert.ok(!isPositionRejection("dial tcp: connection refused"));
  assert.ok(!isPositionRejection(""));
});

test("prForFinding matches repo and number, preferring the owner when the finding carries one", () => {
  const prs = [
    { owner: "acme", repo: "api", number: 5 },
    { owner: "fork", repo: "api", number: 5 },
    { owner: "acme", repo: "web", number: 9 },
  ];
  assert.equal(prForFinding(prs, { repo: "fork/api", pr_number: 5 }), prs[1]);
  assert.equal(prForFinding(prs, { repo: "api", pr_number: 5 }), prs[0]);
  assert.equal(prForFinding(prs, { repo: "ACME/web", pr_number: 9 }), prs[2]);
  assert.equal(prForFinding(prs, { repo: "nobody/api", pr_number: 5 }), prs[0]);
  assert.equal(prForFinding(prs, { repo: "api", pr_number: 6 }), null);
});
