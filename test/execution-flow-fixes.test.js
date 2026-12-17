import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

import { createAgent } from "../src/agent.js";
import { resolveConfig } from "../src/config.js";
import { ApprovalInterruptedError } from "../src/errors.js";
import { chatCompletion } from "../src/llm.js";
import { startMockLlm, textResponse, toolCallsResponse } from "../test-support/mock-llm.js";

async function makeTempDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tca-flow-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

async function makeConfig(t, llm, workspace, extra = {}) {
  return resolveConfig(
    {
      llm: { model: "mock-model", timeoutMs: 5_000, ...llm },
      workspace,
      projectMap: { enabled: false },
      cache: { enabled: false },
      ...extra,
    },
    { baseDir: workspace },
  );
}

test("an abort is forwarded to a task subagent", async (t) => {
  const dir = await makeTempDir(t);
  const server = await startMockLlm(async () => {
    // Give the parent time to abort after the subagent has started.
    await new Promise((resolve) => setTimeout(resolve, 250));
    return textResponse("subagent done");
  });
  t.after(() => server.close());

  const config = await makeConfig(t, { url: server.url, stream: false }, dir, {
    subagent: { maxDepth: 1, delegateReads: false },
  });
  const events = [];
  let started;
  const startedPromise = new Promise((resolve) => {
    started = resolve;
  });
  const agent = createAgent({
    config,
    onEvent: (event) => {
      events.push(event);
      if (event.type === "subagent_start") started();
    },
  });

  const controller = new AbortController();
  const running = agent.runSubagent("inspect the workspace", 1, {}, controller.signal);
  await startedPromise;
  controller.abort();

  await assert.rejects(running, /abort/i);
  const ended = events.find((event) => event.type === "subagent_end");
  assert.equal(ended?.ok, false);
  assert.match(ended.error, /abort/i);
});

test("an interrupted approval is an abort, not a user decline", async (t) => {
  const dir = await makeTempDir(t);
  await fs.writeFile(path.join(dir, "a.txt"), "data", "utf8");
  const server = await startMockLlm((body) =>
    body.messages.some((message) => message.role === "tool")
      ? textResponse("done")
      : toolCallsResponse([{ id: "del-1", name: "delete_path", arguments: { path: "a.txt" } }]),
  );
  t.after(() => server.close());

  const config = await makeConfig(t, { url: server.url, stream: false }, dir);
  const agent = createAgent({ config });
  agent.approve = async () => {
    throw new ApprovalInterruptedError();
  };

  await assert.rejects(
    () => agent.run("delete a.txt"),
    (error) => /aborted/i.test(error.message) && error.code === "ERR_AGENT_ABORTED",
  );
  const toolResult = agent.messages.find((message) => message.role === "tool");
  assert.match(toolResult.content, /aborted by the user/i);
  assert.doesNotMatch(toolResult.content, /declined/i);
  assert.equal(await fs.readFile(path.join(dir, "a.txt"), "utf8"), "data");
});

test("a continuation that fails before a new response keeps the run resumable", async (t) => {
  const dir = await makeTempDir(t);
  const server = await startMockLlm(() => textResponse("finished"));
  t.after(() => server.close());

  const config = await makeConfig(t, { url: server.url, stream: false }, dir);
  const agent = createAgent({ config });
  agent._pendingNudge = true; // the prior run made progress

  const controller = new AbortController();
  controller.abort();
  await assert.rejects(() => agent.continueRun({ signal: controller.signal }), /aborted/i);
  assert.equal(agent.canContinue, true);

  assert.equal(await agent.continueRun(), "finished");
  assert.equal(agent.canContinue, false);
});

test("aborting during retry backoff stops without waiting for the delay", async (t) => {
  const server = await startMockLlm((_body, index) =>
    index === 0 ? { status: 500, body: { error: "retry me" } } : textResponse("retried"),
  );
  t.after(() => server.close());

  const controller = new AbortController();
  const startedAt = Date.now();
  await assert.rejects(
    chatCompletion({
      llm: { url: server.url, model: "mock-model", maxRetries: 2 },
      messages: [{ role: "user", content: "go" }],
      signal: controller.signal,
      onRetry: () => controller.abort(),
    }),
    /abort/i,
  );
  assert.ok(Date.now() - startedAt < 400, "backoff sleep should have been interrupted");
  assert.equal(server.requests.length, 1, "no retry should be sent after abort");
});
