import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import { makeTempDir } from "./helpers.mjs";
import {
  ensureStateDir,
  markJobCancelled,
  removeJobArtifacts,
  resolveCancelMarkerFile,
  resolveJobFile,
  resolveJobLogFile,
  resolveJobsDir,
  resolvePluginDataDir,
  resolveStateDir,
  resolveStateFile,
  setConfig,
  upsertJob,
  writeJobFile
} from "../plugins/opencode/scripts/lib/state.mjs";
import { createJobLogFile as createOpencodeJobLogFile } from "../plugins/opencode/scripts/lib/tracked-jobs.mjs";
import * as piState from "../plugins/pi/scripts/lib/state.mjs";
import { createJobLogFile as createPiJobLogFile } from "../plugins/pi/scripts/lib/tracked-jobs.mjs";
import * as dshState from "../plugins/dsh/scripts/lib/state.mjs";
import { createJobLogFile as createDshJobLogFile } from "../plugins/dsh/scripts/lib/tracked-jobs.mjs";

test("resolveStateDir uses a temp-backed per-workspace directory", () => {
  const workspace = makeTempDir();
  const stateDir = resolveStateDir(workspace);

  assert.equal(stateDir.startsWith(os.tmpdir()), true);
  assert.match(path.basename(stateDir), /.+-[a-f0-9]{16}$/);
  assert.match(stateDir, new RegExp(`^${os.tmpdir().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
});

test("resolveStateDir uses this plugin's data dir when it is provided", () => {
  const workspace = makeTempDir();
  const pluginDataDir = path.join(makeTempDir(), "opencode-cc-extensions");
  const previous = process.env.OPENCODE_COMPANION_DATA;
  process.env.OPENCODE_COMPANION_DATA = pluginDataDir;

  try {
    const stateDir = resolveStateDir(workspace);
    assert.equal(stateDir.startsWith(path.join(pluginDataDir, "state")), true);
    assert.match(path.basename(stateDir), /.+-[a-f0-9]{16}$/);
  } finally {
    if (previous == null) {
      delete process.env.OPENCODE_COMPANION_DATA;
    } else {
      process.env.OPENCODE_COMPANION_DATA = previous;
    }
  }
});

test("another plugin's CLAUDE_PLUGIN_DATA in the shared session env is ignored", () => {
  // codex-plugin-cc exports CLAUDE_PLUGIN_DATA into the same session env file.
  assert.equal(resolvePluginDataDir({ CLAUDE_PLUGIN_DATA: "/data/codex-openai-codex" }), null);
  assert.equal(resolvePluginDataDir({ CLAUDE_PLUGIN_DATA: "/data/opencode-cc-extensions" }), "/data/opencode-cc-extensions");
  assert.equal(
    resolvePluginDataDir({ CLAUDE_PLUGIN_DATA: "/data/codex-openai-codex", OPENCODE_COMPANION_DATA: "/data/opencode-cc-extensions" }),
    "/data/opencode-cc-extensions"
  );
});

test("creating a job prunes the oldest finished jobs beyond the cap and keeps active ones", () => {
  const workspace = makeTempDir();
  const total = 53;
  for (let index = 0; index < total; index += 1) {
    const id = `job-${String(index).padStart(2, "0")}`;
    const logFile = resolveJobLogFile(workspace, id);
    fs.writeFileSync(logFile, "log\n");
    // job-00 stays running even though it is the oldest.
    writeJobFile(workspace, id, { id, status: index === 0 ? "running" : "completed", logFile });
  }
  upsertJob(workspace, { id: "job-new", status: "queued" });

  const remaining = fs.readdirSync(path.dirname(resolveJobFile(workspace, "job-new"))).filter((name) => name.endsWith(".json"));
  assert.equal(remaining.includes("job-00.json"), true, "an active job is never pruned");
  assert.equal(remaining.includes("job-new.json"), true);
  assert.equal(remaining.length, 51);
  assert.equal(fs.existsSync(resolveJobLogFile(workspace, "job-01")), false, "pruned jobs lose their log too");
});

test("config updates keep jobs written by older versions in state.json", () => {
  const workspace = makeTempDir();
  ensureStateDir(workspace);
  const stateFile = resolveStateFile(workspace);
  fs.writeFileSync(stateFile, JSON.stringify({ version: 1, config: { stopReviewGate: false }, jobs: [{ id: "old", status: "completed" }] }));
  return import("../plugins/opencode/scripts/lib/state.mjs").then(({ setConfig, loadState }) => {
    setConfig(workspace, "stopReviewGate", true);
    const state = loadState(workspace);
    assert.equal(state.config.stopReviewGate, true);
    assert.deepEqual(state.jobs.map((job) => job.id), ["old"]);
  });
});

test("a stale write after cancel is reverted to cancelled when the cancel marker exists", async () => {
  const { enforceCancelMarker } = await import("../plugins/opencode/scripts/lib/tracked-jobs.mjs");
  const { markJobCancelled, upsertJob, writeJobFile, readJobFile, loadState } = await import("../plugins/opencode/scripts/lib/state.mjs");
  const workspace = makeTempDir();
  writeJobFile(workspace, "task-x", { id: "task-x", status: "queued", pid: 42 });
  upsertJob(workspace, { id: "task-x", status: "queued", pid: 42 });

  assert.equal(enforceCancelMarker(workspace, "task-x"), false);
  markJobCancelled(workspace, "task-x");
  // A launcher that read the job before cancel finished writes its stale queued copy back.
  writeJobFile(workspace, "task-x", { id: "task-x", status: "queued", pid: 42 });
  assert.equal(enforceCancelMarker(workspace, "task-x"), true);

  assert.equal(readJobFile(resolveJobFile(workspace, "task-x")).status, "cancelled");
  assert.equal(loadState(workspace).jobs.find((job) => job.id === "task-x").status, "cancelled");
});

test("concurrent job updates from separate processes are never lost", async () => {
  const { spawn } = await import("node:child_process");
  const workspace = makeTempDir();
  const stateModule = new URL("../plugins/opencode/scripts/lib/state.mjs", import.meta.url).href;
  const script = `
    const { upsertJob } = await import(${JSON.stringify(stateModule)});
    const [workspace, worker] = process.argv.slice(1);
    for (let index = 0; index < 8; index += 1) {
      upsertJob(workspace, { id: "job-" + worker + "-" + index, status: "running" });
    }
  `;
  await Promise.all(
    Array.from({ length: 5 }, (_, worker) =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ["--input-type=module", "-e", script, workspace, String(worker)], { stdio: "inherit" });
        child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`worker exited ${code}`))));
      })
    )
  );
  const { loadState } = await import("../plugins/opencode/scripts/lib/state.mjs");
  assert.equal(loadState(workspace).jobs.length, 40);
});

test("readers show a marked job as cancelled even if a later write says running", async () => {
  const { loadState, markJobCancelled, upsertJob, writeJobFile, readJobFile } = await import("../plugins/opencode/scripts/lib/state.mjs");
  const workspace = makeTempDir();
  upsertJob(workspace, { id: "task-a", status: "running", pid: 7 });
  writeJobFile(workspace, "task-a", { id: "task-a", status: "running", pid: 7 });
  markJobCancelled(workspace, "task-a");
  assert.equal(loadState(workspace).jobs[0].status, "cancelled");
  assert.equal(readJobFile(resolveJobFile(workspace, "task-a")).status, "cancelled");
});

test("readJobFileRaw keeps the real pids of a cancel-marked job for the cancel path", async () => {
  const { markJobCancelled, readJobFileRaw, writeJobFile } = await import("../plugins/opencode/scripts/lib/state.mjs");
  const workspace = makeTempDir();
  writeJobFile(workspace, "task-p", { id: "task-p", status: "running", pid: 11, runnerPid: 12 });
  markJobCancelled(workspace, "task-p");
  const raw = readJobFileRaw(resolveJobFile(workspace, "task-p"));
  assert.equal(raw.pid, 11);
  assert.equal(raw.runnerPid, 12);
});

test("enforcing a cancel marker keeps the pids so cancel can still stop those processes", async () => {
  const { enforceCancelMarker } = await import("../plugins/opencode/scripts/lib/tracked-jobs.mjs");
  const { markJobCancelled, readJobFileRaw } = await import("../plugins/opencode/scripts/lib/state.mjs");
  const workspace = makeTempDir();
  writeJobFile(workspace, "task-k", { id: "task-k", status: "running", pid: 21, runnerPid: 22 });
  markJobCancelled(workspace, "task-k");
  assert.equal(enforceCancelMarker(workspace, "task-k"), true);
  const raw = readJobFileRaw(resolveJobFile(workspace, "task-k"));
  assert.equal(raw.status, "cancelled");
  assert.equal(raw.pid, 21);
  assert.equal(raw.runnerPid, 22);
});

const COMPANION_PLUGINS = [
  {
    name: "opencode",
    prefix: "opencode-companion",
    envVar: "OPENCODE_COMPANION_DATA",
    sharedPrefix: "opencode-cc-extensions",
    state: {
      ensureStateDir,
      markJobCancelled,
      removeJobArtifacts,
      resolveCancelMarkerFile,
      resolveJobFile,
      resolveJobLogFile,
      resolveJobsDir,
      resolveStateDir,
      resolveStateFile,
      setConfig,
      writeJobFile
    },
    createJobLogFile: createOpencodeJobLogFile
  },
  {
    name: "pi",
    prefix: "pi-companion",
    envVar: "PI_COMPANION_DATA",
    sharedPrefix: "pi-cc-extensions",
    state: piState,
    createJobLogFile: createPiJobLogFile
  },
  {
    name: "dsh",
    prefix: "dsh-companion",
    envVar: "DSH_COMPANION_DATA",
    sharedPrefix: "dsh-cc-extensions",
    state: dshState,
    createJobLogFile: createDshJobLogFile
  }
];

function withEnv(overrides, fn) {
  const previous = new Map();
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, process.env[key]);
    if (value == null) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of previous.entries()) {
      if (value == null) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

test("POSIX fallback state root is UID-scoped, created with 0700, and files use 0600", { skip: process.platform === "win32" }, () => {
  const isolatedTmp = makeTempDir();
  const uid = process.getuid();

  withEnv(
    {
      TMPDIR: isolatedTmp,
      CLAUDE_PLUGIN_DATA: null,
      OPENCODE_COMPANION_DATA: null,
      PI_COMPANION_DATA: null,
      DSH_COMPANION_DATA: null
    },
    () => {
      for (const plugin of COMPANION_PLUGINS) {
        const workspace = makeTempDir();
        const stateDir = plugin.state.resolveStateDir(workspace);
        const expectedRoot = path.join(isolatedTmp, `${plugin.prefix}-${uid}`);
        assert.equal(path.dirname(stateDir), expectedRoot, plugin.name);

        plugin.state.setConfig(workspace, "stopReviewGate", true);
        const jobFile = plugin.state.writeJobFile(workspace, "job-perms", { id: "job-perms", status: "queued" });
        const logFile = plugin.createJobLogFile(workspace, "job-perms", "perm test");
        plugin.state.markJobCancelled(workspace, "job-perms");
        const cancelFile = plugin.state.resolveCancelMarkerFile(workspace, "job-perms");
        const stateFile = plugin.state.resolveStateFile(workspace);
        const jobsDir = plugin.state.resolveJobsDir(workspace);

        assert.equal(fs.lstatSync(expectedRoot).mode & 0o777, 0o700, `${plugin.name} root dir`);
        assert.equal(fs.lstatSync(stateDir).mode & 0o777, 0o700, `${plugin.name} state dir`);
        assert.equal(fs.lstatSync(jobsDir).mode & 0o777, 0o700, `${plugin.name} jobs dir`);
        assert.equal(fs.lstatSync(stateFile).mode & 0o777, 0o600, `${plugin.name} state.json`);
        assert.equal(fs.lstatSync(jobFile).mode & 0o777, 0o600, `${plugin.name} job.json`);
        assert.equal(fs.lstatSync(logFile).mode & 0o777, 0o600, `${plugin.name} job.log`);
        assert.equal(fs.lstatSync(cancelFile).mode & 0o777, 0o600, `${plugin.name} job.cancelled`);
      }
    }
  );
});

test("resolveStateDir rejects symlinked, permissive, or non-directory fallback roots on POSIX", { skip: process.platform === "win32" }, () => {
  const uid = process.getuid();

  for (const plugin of COMPANION_PLUGINS) {
    const workspace = makeTempDir();
    const envPattern = new RegExp(plugin.envVar);

    const symlinkTmp = makeTempDir();
    const targetDir = makeTempDir();
    fs.symlinkSync(targetDir, path.join(symlinkTmp, `${plugin.prefix}-${uid}`));
    withEnv({ TMPDIR: symlinkTmp, CLAUDE_PLUGIN_DATA: null, [plugin.envVar]: null }, () => {
      assert.throws(() => plugin.state.resolveStateDir(workspace), envPattern, `${plugin.name} symlink`);
    });

    const permissiveTmp = makeTempDir();
    const permissiveRoot = path.join(permissiveTmp, `${plugin.prefix}-${uid}`);
    fs.mkdirSync(permissiveRoot, { mode: 0o755 });
    fs.chmodSync(permissiveRoot, 0o755);
    withEnv({ TMPDIR: permissiveTmp, CLAUDE_PLUGIN_DATA: null, [plugin.envVar]: null }, () => {
      assert.throws(() => plugin.state.resolveStateDir(workspace), envPattern, `${plugin.name} mode 0755`);
    });

    const fileTmp = makeTempDir();
    fs.writeFileSync(path.join(fileTmp, `${plugin.prefix}-${uid}`), "not a dir\n", { mode: 0o600 });
    withEnv({ TMPDIR: fileTmp, CLAUDE_PLUGIN_DATA: null, [plugin.envVar]: null }, () => {
      assert.throws(() => plugin.state.resolveStateDir(workspace), envPattern, `${plugin.name} non-directory`);
    });
  }
});

test("explicit companion data and CLAUDE_PLUGIN_DATA directories with 0755 permissions continue to work", { skip: process.platform === "win32" }, () => {
  for (const plugin of COMPANION_PLUGINS) {
    const workspace = makeTempDir();
    const customData = path.join(makeTempDir(), plugin.sharedPrefix);
    fs.mkdirSync(customData, { mode: 0o755 });
    fs.chmodSync(customData, 0o755);

    withEnv({ [plugin.envVar]: customData, CLAUDE_PLUGIN_DATA: null }, () => {
      plugin.state.writeJobFile(workspace, "job-custom", { id: "job-custom", status: "completed" });
      assert.equal(fs.existsSync(plugin.state.resolveJobFile(workspace, "job-custom")), true, `${plugin.name} explicit env`);
    });

    withEnv({ [plugin.envVar]: null, CLAUDE_PLUGIN_DATA: customData }, () => {
      plugin.state.writeJobFile(workspace, "job-shared", { id: "job-shared", status: "completed" });
      assert.equal(fs.existsSync(plugin.state.resolveJobFile(workspace, "job-shared")), true, `${plugin.name} CLAUDE_PLUGIN_DATA`);
    });
  }
});

test("removeJobArtifacts confines logFile deletion to resolveJobsDir and rejects invalid job ids", () => {
  for (const plugin of COMPANION_PLUGINS) {
    const workspace = makeTempDir();
    const outsideDir = makeTempDir();
    const outsideFile = path.join(outsideDir, "keep-me.log");
    fs.writeFileSync(outsideFile, "important\n");

    const jobFile = plugin.state.writeJobFile(workspace, "job-confined", {
      id: "job-confined",
      status: "completed",
      logFile: outsideFile
    });
    const inDirLog = plugin.createJobLogFile(workspace, "job-legit", "legit");
    const legitJobFile = plugin.state.writeJobFile(workspace, "job-legit", {
      id: "job-legit",
      status: "completed",
      logFile: inDirLog
    });

    plugin.state.removeJobArtifacts(workspace, { id: "job-confined", logFile: outsideFile });
    assert.equal(fs.existsSync(jobFile), false, `${plugin.name} removes job file`);
    assert.equal(fs.existsSync(outsideFile), true, `${plugin.name} refuses to unlink outside logFile`);

    const traversalLog = path.join(plugin.state.resolveJobsDir(workspace), "..", "..", "traversal-target.log");
    fs.writeFileSync(path.resolve(traversalLog), "keep\n");
    plugin.state.removeJobArtifacts(workspace, { id: "job-confined", logFile: traversalLog });
    assert.equal(fs.existsSync(path.resolve(traversalLog)), true, `${plugin.name} refuses to unlink traversal logFile`);
    fs.unlinkSync(path.resolve(traversalLog));

    plugin.state.removeJobArtifacts(workspace, { id: "job-legit", logFile: inDirLog });
    assert.equal(fs.existsSync(legitJobFile), false, `${plugin.name} removes legit job file`);
    assert.equal(fs.existsSync(inDirLog), false, `${plugin.name} removes in-dir logFile`);

    for (const badId of ["../escape", "nested/id", "bad id", ""]) {
      assert.throws(() => plugin.state.resolveJobFile(workspace, badId), /Invalid job id/, `${plugin.name} ${badId}`);
      assert.throws(() => plugin.state.resolveJobLogFile(workspace, badId), /Invalid job id/, `${plugin.name} ${badId}`);
      assert.throws(() => plugin.state.resolveCancelMarkerFile(workspace, badId), /Invalid job id/, `${plugin.name} ${badId}`);
      plugin.state.removeJobArtifacts(workspace, { id: badId, logFile: outsideFile });
      assert.equal(fs.existsSync(outsideFile), true, `${plugin.name} invalid id does not unlink`);
    }
  }
});
