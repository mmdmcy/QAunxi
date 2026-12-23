import { it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { captureCodexSessionTarget } from "../evidence/codexSession.ts";
import { reviewSession } from "../checks/codexSessionChecks.ts";

it("matches recorded scenario results through Stop without borrowing another checkout", async t => {
  const root = mkdtempSync(join(tmpdir(), "scenario-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "project");
  const qa = join(root, "sample-qa");
  for (const dir of ["sessions", "project", "sample-qa", "other-qa", "repo/sample-qa/.git"]) {
    mkdirSync(join(root, dir), {recursive: true});
  }
  const at = (s: number) => new Date(1700000000000 + 1000 * s).toISOString();
  const message = (s: number, type: string, message: string) => ({ type: "event_msg", timestamp: at(s), payload: { type, message } });
  const run = (s: number, dir: string, command: string, output: string, exit = 0) => ({
    type: "event_msg", timestamp: at(s), payload: {type: "item_completed", item: {
      id: "exec-" + s, type: "CommandExecution", command: ["/bin/bash", "-lc", command], cwd: pathToFileURL(dir).href,
      duration: {secs: 0, nanos: 1000}, status: exit ? "failed" : "completed", exit_code: exit, aggregated_output: output
    }}
  });
  const test = "python3 verify.py allow reject";
  const output = "allow 0 isolated profile true\nworker\nallow PASS\nreject PASS";
  const partial = "allow 0 isolated profile true\nworker\nallow PASS\n";
  const save = (out: string) => run(4, qa, "python3 verify-results.py", out);
  const cases = {
    valid: [run(3, qa, test, output)],
    truncated: [run(3, cwd, "set -e\ncd " + qa + "\n" + test, partial + "x".repeat(4000)), save("PASS allow\nPASS reject")],
    failed: [run(3, qa, test, output, 1)],
    wrong: [run(3, join(root, "repo/sample-qa"), test, output)],
    unrelated: [run(3, join(root, "other-qa"), test, output)],
    masked: [run(3, qa, test + " || true", output)],
    echoed: [run(3, qa, "echo allow PASS; " + test, output)],
    partial: [run(3, qa, test, partial), save("PASS allow\nPASS reject")],
    mismatch: [run(3, qa, test, partial + "x".repeat(4000)), save("PASS allow\nPASS other")],
    summary: [save("PASS allow\nPASS reject")],
    changed: [run(3, qa, test, output), run(4, cwd, "cp a b", "")],
  };
  for (const [name, commands] of Object.entries(cases)) {
    const rows = [
      {type:"session_meta", payload:{id:name, cwd}},
      message(1, "user_message", "QA everything on sample."),
      run(2, cwd, "node -e 'const cp=require(\"child_process\");cp.spawnSync()'", ""),
      ...commands,
      message(5, "agent_message", "Sample passed the controlled tests. Verified the real client.")
    ];
    writeFileSync(join(root, "sessions", "rollout-" + name + ".jsonl"), rows.map(r => JSON.stringify(r)).join("\n"));
    const session = await captureCodexSessionTarget({target:{kind:"codex-session", id:"s", cwd, codexHome:root, sessionId:name,agent:"codex"},
      learning:{enabled:false,autoPromoteExplicit:false}});
    const result = reviewSession(session);
    const ok = name === "valid" || name === "truncated";
    assert.equal(result.verification[0]?.status, ok ? "verified" : name === "failed" ? "contradicted" : "unverified", name);
    assert.equal(result.findings.some(f=>f.evidence?.includes("exercise the changed path through its real entry point")), !ok, name);
    if (!["valid","wrong","failed"].includes(name)) continue;
    const out = join(root, name);
    const hook = spawnSync(process.execPath, [resolve("src/cli.ts"), "codex","hook","--event","Stop","--no-learning","--out",out],
      { cwd, env:{ ...process.env, CODEX_HOME:root, QAUNXI_STATE_DIR:root }, input: JSON.stringify({cwd,session_id:name}), encoding:"utf8" });
    assert.equal(hook.status, 0, hook.stderr);
    const report = readFileSync(join(out, readdirSync(out)[0], "report.json"), "utf8");
    assert.equal(report.includes("verification-claim-without-evidence"), !ok, name);
    assert.equal(report.includes("exercise the changed path through its real entry point"), !ok, name);
  }
});

it("keeps rapid separate completions and resolves a wrapper by its execution ID", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "execution-"));
  t.after(() => rmSync(cwd, {recursive:true, force:true}));
  mkdirSync(join(cwd, "sessions"));
  const command = "go test ./...";
  const done = (id: string, exit: number) => ({type:"event_msg", payload:{type:"item_completed",item:{
    id,type:"CommandExecution",command:["bash","-c",command],cwd:pathToFileURL(cwd).href,
    status:exit ? "failed":"completed",exit_code:exit,duration:{secs:0,nanos:1},aggregated_output:"TOKEN=sample-marker"
  }}});
  const records = [
    {type:"session_meta",payload:{id:"exec",cwd}},
    {type:"response_item",payload:{type:"function_call",name:"exec_command",call_id:"first",arguments:JSON.stringify({cmd:command})}},
    done("first",1),
    {type:"response_item",payload:{type:"function_call_output",call_id:"first",output:"Process exited with code 1"}},
    done("second",0), done("third",0)
  ];
  writeFileSync(join(cwd,"sessions","rollout-exec.jsonl"), records.map((record,i)=>JSON.stringify({
    timestamp:new Date(1700000000000 + i).toISOString(),...record
  })).join("\n"));
  const session=await captureCodexSessionTarget({target:{kind:"codex-session",id:"s",agent:"codex",cwd,codexHome:cwd,sessionId:"exec"},
    learning:{enabled:false,autoPromoteExplicit:false}});
  assert.deepEqual(session.commands.map(c=>c.exitCode),[1,0,0]);
  assert.ok(session.commands.every(c=>c.cwd===cwd && !c.outputSample?.includes("sample-marker")));
});
