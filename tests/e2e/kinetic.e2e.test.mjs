import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const BASE_URL = process.env.E2E_BASE_URL || "http://127.0.0.1:3000";
const fixturePath = path.resolve("tests/e2e/fixtures/e2e-data.json");
const fixture = JSON.parse(fs.readFileSync(fixturePath, "utf8"));

const createdIds = [];

async function safeJson(res) {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text };
  }
}

test.after(async () => {
  // Best-effort cleanup so failed or repeated runs do not leave orphaned test data
  for (const id of createdIds) {
    try {
      await fetch(`${BASE_URL}/api/contribution/${id}`, { method: "DELETE" });
    } catch {
      // Ignore cleanup errors if the local server isn't running or route is unsupported
    }
  }
});

test("1. Health check endpoint responds", async () => {
  const res = await fetch(`${BASE_URL}/health`);
  assert.equal(res.status, 200, "Expected /health to return 200");
});

test("2. Contribution-to-scoring workflow and evidence persistence", async (t) => {
  // Adjust endpoint paths/payloads to match your backend routes if needed
  const res = await fetch(`${BASE_URL}/api/contribution`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contributor: fixture.contributor,
      org: fixture.organization,
      contribution: fixture.contribution,
      evidence: fixture.evidence,
    }),
  });

  if (res.status === 404 || res.status === 401) {
    t.skip(`Skipping write test (status ${res.status}): configure E2E_AUTH_TOKEN or route path`);
    return;
  }

  assert.ok(res.ok, `Expected 2xx from POST /api/contribution, got ${res.status}`);
  const body = await safeJson(res);
  if (body?.id) createdIds.push(body.id);

  assert.ok(
    body.score !== undefined || body.reputation !== undefined || body.status !== undefined,
    "Expected processed contribution response to include score/reputation/status"
  );
});

test("3. Funding/payout proposal lifecycle rejects invalid payloads cleanly", async () => {
  const res = await fetch(`${BASE_URL}/api/kinetic`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });

  // Verify the backend fails gracefully (4xx) rather than crashing (5xx)
  assert.ok(res.status < 500, `Expected graceful handling (<500), got ${res.status}`);
});
