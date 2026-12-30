import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createProcessManager } from "../src/tools/process-manager.js";
import { createTools, runTool } from "../src/tools/index.js";
import { resolveConfig } from "../src/config.js";
import { createAgent } from "../src/agent.js";
import { startMockLlm, toolCallsResponse, textResponse } from "../test-support/mock-llm.js";

async function setup(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "tca-process-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const config = await resolveConfig({ workspace: dir, llm: { url: "http://127.0.0.1:1/v1", model: "test", stream: false }, projectMap: { enabled: false }, cache: { enabled: false } }, { baseDir: dir });
  const manager = createProcessManager({ workspace: dir });
  t.after(() => manager.close());
  return { dir, config, manager, tools: createTools({ config, processManager: manager }) };
}

test("managed server supports API verification, status, bounded output and stop", async (t) => {
  const { dir, tools } = await setup(t);
  await fs.writeFile(path.join(dir, "server.cjs"), `require('http').createServer((q,s)=>{s.setHeader('content-type','application/json');s.end(JSON.stringify({ok:true,path:q.url}))}).listen(0,'127.0.0.1',function(){console.log('PORT='+this.address().port)});`);
  const started = await runTool(tools, "execute_command", { command: 'node server.cjs', background: true });
  assert.ok(started.ok, started.output);
  const child = JSON.parse(started.output);
  assert.equal(child.status, "running");
  assert.match(child.id, /^process-/);
  let status = JSON.parse((await runTool(tools, "manage_process", { action: "status", process_id: child.id, waitMs: 2500 })).output);
  // Output may arrive just before or after the first status request.
  if (!status.stdout.includes("PORT=")) status = JSON.parse((await runTool(tools, "manage_process", { action: "status", process_id: child.id, waitMs: 2500 })).output);
  const port = Number(status.stdout.match(/PORT=(\d+)/)?.[1]);
  assert.ok(port, JSON.stringify(status));
  assert.deepEqual(await (await fetch(`http://127.0.0.1:${port}/health`)).json(), { ok: true, path: "/health" });
  assert.equal(JSON.parse((await runTool(tools, "manage_process", { action: "list" })).output)[0].id, child.id);
  const stopped = JSON.parse((await runTool(tools, "manage_process", { action: "stop", process_id: child.id })).output);
  assert.equal(stopped.status, "exited");
  await assert.rejects(fetch(`http://127.0.0.1:${port}/health`));
  assert.equal((await runTool(tools, "manage_process", { action: "status", process_id: "process-999" })).ok, false);
});

test("background startup obeys command policy and validates options", async (t) => {
  const { tools } = await setup(t);
  assert.match((await runTool(tools, "execute_command", { command: "cat secret.txt", background: true })).output, /not for reading files/);
  assert.match((await runTool(tools, "execute_command", { command: "node -v", background: true, timeoutMs: 200 })).output, /timeoutMs does not apply/);
  assert.match((await runTool(tools, "manage_process", { action: "status", process_id: "missing" })).output, /Unknown managed process/);
  assert.deepEqual(JSON.parse((await runTool(tools, "manage_process", { action: "list" })).output), []);
});

test("background start uses the same permission and approval paths as foreground commands", async (t) => {
  const { dir } = await setup(t);
  const command = "node -v";
  const server = await startMockLlm((body, i) => i === 0 ? toolCallsResponse([{ id: "a", name: "execute_command", arguments: { command, background: true } }]) : textResponse("done"));
  t.after(() => server.close());
  const config = await resolveConfig({ workspace: dir, llm: { url: server.url, model: "test", stream: false }, permissions: { deny: ["Bash(node *)"] }, projectMap: { enabled: false }, cache: { enabled: false } }, { baseDir: dir });
  const agent = createAgent({ config });
  t.after(() => agent.close());
  assert.equal(await agent.run("run server"), "done");
  assert.match(agent.messages.find((m) => m.role === "tool").content, /denied by the permissions configuration/);
  assert.deepEqual(agent.processManager.list(), []);
});

test("close stops running processes; subagents cannot start managed children", async (t) => {
  const { dir, config, manager, tools } = await setup(t);
  await fs.writeFile(path.join(dir, "wait.cjs"), "setInterval(()=>{},1000);\n");
  const started = JSON.parse((await runTool(tools, "execute_command", { command: "node wait.cjs", background: true })).output);
  const nested = createTools({ config, depth: 1, runSubagent: async () => "" });
  assert.equal(nested.some((tool) => tool.name === "manage_process"), false);
  assert.match((await runTool(nested, "execute_command", { command: "node wait.cjs", background: true })).output, /only available to the root agent/);
  await manager.close();
  assert.equal((await manager.status(started.id)).status, "exited");
  await assert.rejects(() => manager.start("node -v"), /closed/);
});

test("completed processes report exit status and retain complete output", async (t) => {
  const { dir, tools } = await setup(t);
  await fs.writeFile(path.join(dir, "output.cjs"), "process.stdout.write('x'.repeat(40000) + 'END'); process.exitCode = 7;\n");
  const child = JSON.parse((await runTool(tools, "execute_command", { command: "node output.cjs", background: true })).output);
  let status;
  for (let i = 0; i < 5; i++) {
    status = JSON.parse((await runTool(tools, "manage_process", { action: "status", process_id: child.id, waitMs: 1000 })).output);
    if (status.status === "exited") break;
  }
  assert.equal(status.status, "exited");
  assert.equal(status.exitCode, 7);
  assert.equal(status.stdoutTruncated, false);
  assert.equal(status.stdout, "x".repeat(40000) + "END");
});

test("background starts honor execute_command approval", async (t) => {
  const { dir } = await setup(t);
  const server = await startMockLlm((body, i) => i === 0 ? toolCallsResponse([{ id: "a", name: "execute_command", arguments: { command: "node -v", background: true } }]) : textResponse("done"));
  t.after(() => server.close());
  const config = await resolveConfig({ workspace: dir, llm: { url: server.url, model: "test", stream: false }, approval: { execute_command: "ask" }, projectMap: { enabled: false }, cache: { enabled: false } }, { baseDir: dir });
  let approvals = 0;
  const agent = createAgent({ config, approve: () => { approvals++; return false; } });
  t.after(() => agent.close());
  assert.equal(await agent.run("run server"), "done");
  assert.equal(approvals, 1);
  assert.deepEqual(agent.processManager.list(), []);
  assert.match(agent.messages.find((m) => m.role === "tool").content, /user declined/);
});

test("stopping a managed command also terminates a descendant that ignores SIGTERM", { skip: process.platform === "win32" }, async (t) => {
  const { dir, tools } = await setup(t);
  await fs.writeFile(path.join(dir, "child.cjs"), "process.on('SIGTERM',()=>{}); require('http').createServer((q,s)=>s.end('alive')).listen(0,'127.0.0.1',function(){console.log('PORT='+this.address().port)});\n");
  await fs.writeFile(path.join(dir, "parent.cjs"), "const {spawn}=require('child_process'); spawn(process.execPath,['child.cjs'],{stdio:'inherit'}); process.on('SIGTERM',()=>process.exit(0)); setInterval(()=>{},1000);\n");
  const child = JSON.parse((await runTool(tools, "execute_command", { command: "node parent.cjs", background: true })).output);
  let status = JSON.parse((await runTool(tools, "manage_process", { action: "status", process_id: child.id, waitMs: 3000 })).output);
  if (!status.stdout.includes("PORT=")) status = JSON.parse((await runTool(tools, "manage_process", { action: "status", process_id: child.id, waitMs: 3000 })).output);
  const port = Number(status.stdout.match(/PORT=(\d+)/)?.[1]);
  assert.ok(port, JSON.stringify(status));
  assert.equal(await (await fetch(`http://127.0.0.1:${port}/`)).text(), "alive");
  await runTool(tools, "manage_process", { action: "stop", process_id: child.id });
  await assert.rejects(fetch(`http://127.0.0.1:${port}/`));
});

test("cancelling a status wait does not terminate the managed process", async (t) => {
  const { dir, manager, tools } = await setup(t);
  await fs.writeFile(path.join(dir, "wait.cjs"), "setInterval(()=>{},1000);\n");
  const started = JSON.parse((await runTool(tools, "execute_command", { command: "node wait.cjs", background: true })).output);
  const controller = new AbortController();
  const waiting = runTool(tools, "manage_process", { action: "status", process_id: started.id, waitMs: 5000 }, { signal: controller.signal });
  controller.abort();
  assert.equal((await waiting).ok, false);
  assert.equal((await manager.status(started.id)).status, "running");
});

test("completed records stop idempotently and cannot affect another manager", async (t) => {
  const { dir, manager } = await setup(t);
  const other = createProcessManager({ workspace: dir });
  t.after(() => other.close());
  const completed = await manager.start('node -e "process.exit(0)"');
  await manager.status(completed.id, 1000);
  const stopped = await manager.stop(completed.id);
  assert.equal(stopped.status, "exited");
  assert.deepEqual(await manager.stop(completed.id), stopped);
  const live = await other.start('node -e "setInterval(()=>{},1000)"');
  await manager.close();
  assert.equal((await other.status(live.id)).status, "running");
});

test("concurrent stop and close are idempotent", async (t) => {
  const { manager } = await setup(t);
  const started = await manager.start('node -e "setInterval(()=>{},1000)"');
  const [one, two] = await Promise.all([manager.stop(started.id), manager.stop(started.id), manager.close()]);
  assert.equal(one.status, "exited");
  assert.deepEqual(two, one);
  await manager.close();
});
