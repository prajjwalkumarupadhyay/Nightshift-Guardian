import fs from "node:fs";
import path from "node:path";
import dotenv from "dotenv";

// Omega Cookbook reference breadcrumbs (theme mapping):
// - 39-crash-safe-workflow: step checkpoints in checkpoints/state.json + resumable steps.
// - 41-nightly-scheduled-agent: continuous loop with CYCLE_INTERVAL_MINUTES.
// - 46-planner-solver-verifier-team: Watcher(plan)->Surgeon(solver)->Gatekeeper(verifier).
// - 52-supervise-cli-subagents: Surgeon runs `tirion`, Gatekeeper runs `pytest`/`gh` as supervised CLI steps.

import { fileURLToPath } from "node:url";


import { createFileLogger } from "./lib/logger.js";
import { loadState, setStep, validateStateShape, CHECKPOINT_STEP_VALUES, writeStateAtomic } from "./lib/checkpoints.js";
import { ensureSchema, openNightshiftDb, insertTimelineEvent } from "./lib/db.js";



import { defineHarness } from "@future-agi/omega-sdk";

import { createWatcherAgentProcess } from "./agents/watcher.js";
import { createSurgeonAgentProcess } from "./agents/surgeon.js";
import { createGatekeeperAgentProcess } from "./agents/gatekeeper.js";

function readEnvOrThrow(key) {
  const v = process.env[key];
  if (!v) throw new Error(`Missing required env var: ${key}`);
  return v;
}

function sleepMs(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const WORKSPACE_ROOT = path.resolve(__dirname, "..");

const CHECKPOINT_PATH = path.join(WORKSPACE_ROOT, "checkpoints", "state.json");
const RUN_LOG_PATH = path.join(WORKSPACE_ROOT, "runs", "night-shift.log");
const DB_PATH = path.join(WORKSPACE_ROOT, "data", "nightshift.db");

function checkpointSanity(state, logger) {
  if (!CHECKPOINT_STEP_VALUES.includes(state.step)) {
    logger.warn("Invalid checkpoint step; resetting to IDLE", { step: state.step });
    state.step = "IDLE";
  }
}

async function runCycleOnce({ env, logger, db, state, checkpointWrite }) {
  const nowIso = new Date().toISOString();
  const targetRepoDir = env.TARGET_REPO_DIR;
  const apiUrl = env.TARGET_API_URL;
  const sonarToken = env.SONAR_TOKEN;
  const sonarProjectKey = env.SONAR_TARGET_PROJECT_KEY;

  const cycleId = state.cycleId ?? `cycle-${Date.now()}`;

  logger.info("Cycle start", { cycleId, step: state.step, targetRepoDir });
  const isFresh = state.step === "IDLE";
  const timelineMsg = isFresh
    ? `Starting fresh cycle from IDLE (cycle ${cycleId})`
    : `Resumed interrupted job from checkpoint step: ${state.step} (cycle ${cycleId})`;
  insertTimelineEvent(db, { agent: "System", level: "INFO", message: timelineMsg });

  // Resumption policy:
  // - IDLE => start a watcher run.
  // - ISSUE_FOUND => run surgeon.
  // - BRANCH_READY => run surgeon.
  // - FIX_APPLIED => run gatekeeper.
  // - VERIFIED => finalize: set IDLE.

  if (state.step === "VERIFIED") {
    logger.info("Checkpoint VERIFIED; moving to IDLE", { cycleId });
    setStep(state, {
      step: "IDLE",
      nowIso,
      extra: {
        selectedIssue: null,
        branchName: null,
        prUrl: null,
        honestNote: null,
        testsSummary: null,
        sonarGate: null,
        lastRunSummary: null,
        jobId: null,
        issueTitle: null,
      },
    });
    checkpointWrite(state);
    insertTimelineEvent(db, { agent: "System", level: "INFO", message: `Cycle ${cycleId} concluded previously; now IDLE.` });
    return { resumed: true, cycleId, concluded: true };
  }

  const harness = await defineHarness({ name: `nightshift-guardian-harness/${cycleId}`, rootDir: path.join(WORKSPACE_ROOT, ".omega", cycleId), sandbox: "local" }).start();

  try {
    if (state.step === "IDLE") {
      // Watcher
      insertTimelineEvent(db, { agent: "Watcher", level: "INFO", message: "Starting Watcher" });
      const watcher = harness.defineAgentProcess(createWatcherAgentProcess({ env, logger, db, state, cycleId, checkpointWrite }));
      const res = await watcher.start();
      logger.info("Watcher finished", { cycleId, hasIssue: Boolean(state.selectedIssue), status: res?.record?.status });

      // If watcher found no issue, it should have already set IDLE.
      if (state.step === "IDLE") return { cycleId, concluded: true, resumed: false };
    }

    // Surgeon
    if (state.step === "ISSUE_FOUND" || state.step === "BRANCH_READY") {
      insertTimelineEvent(db, { agent: "Surgeon", level: "INFO", message: "Starting Surgeon" });
      const surgeon = harness.defineAgentProcess(createSurgeonAgentProcess({ env, logger, db, state, cycleId, checkpointWrite }));
      await surgeon.start();
      logger.info("Surgeon finished", { cycleId, step: state.step });
      if (state.step === "IDLE") return { cycleId, concluded: true, resumed: true };
    }

    // Gatekeeper
    if (state.step === "FIX_APPLIED") {
      insertTimelineEvent(db, { agent: "Gatekeeper", level: "INFO", message: "Starting Gatekeeper" });
      const gatekeeper = harness.defineAgentProcess(createGatekeeperAgentProcess({ env, logger, db, state, cycleId, checkpointWrite }));
      await gatekeeper.start();
      logger.info("Gatekeeper finished", { cycleId, step: state.step });
    }

    // After Gatekeeper, we expect the cycle to be VERIFIED => IDLE.
    if (state.step === "VERIFIED") {
      // Next loop iteration will move to IDLE; but do it now for --once friendliness.
      setStep(state, {
        step: "IDLE",
        nowIso,
        extra: { selectedIssue: null, branchName: null, prUrl: null, honestNote: null, testsSummary: null, sonarGate: null, lastRunSummary: null, cycleId: null, lastCycleStartedAt: null, jobId: null, issueTitle: null },
      });
      checkpointWrite(state);
      insertTimelineEvent(db, { agent: "System", level: "INFO", message: `Cycle ${cycleId} completed; entering IDLE.` });
    }

    return { cycleId, concluded: true, resumed: true };
  } finally {
    await harness.stop();
  }
}

async function main() {
  dotenv.config();

  const env = {
    TARGET_REPO_DIR: readEnvOrThrow("TARGET_REPO_DIR"),
    TARGET_API_URL: readEnvOrThrow("TARGET_API_URL"),
    SONAR_TOKEN: readEnvOrThrow("SONAR_TOKEN"),
    SONAR_TARGET_PROJECT_KEY: readEnvOrThrow("SONAR_TARGET_PROJECT_KEY"),
    CYCLE_INTERVAL_MINUTES: Number(readEnvOrThrow("CYCLE_INTERVAL_MINUTES")),
  };

  if (!Number.isFinite(env.CYCLE_INTERVAL_MINUTES) || env.CYCLE_INTERVAL_MINUTES <= 0) {
    throw new Error("CYCLE_INTERVAL_MINUTES must be a positive number");
  }

  fs.mkdirSync(path.join(WORKSPACE_ROOT, "checkpoints"), { recursive: true });
  fs.mkdirSync(path.join(WORKSPACE_ROOT, "runs"), { recursive: true });

  const logger = createFileLogger(RUN_LOG_PATH);

  const state = loadState(CHECKPOINT_PATH);
  validateStateShape(state);
  checkpointSanity(state, logger);

  const db = openNightshiftDb(DB_PATH);
  ensureSchema(db);

  // Expose to agents (closure)
  const checkpointWriteForAgents = (nextState) => {
    writeStateAtomic(CHECKPOINT_PATH, nextState);
    logger.info("Checkpoint saved", { step: nextState.step, cycleId: nextState.cycleId, jobId: nextState.jobId });
  };

  // Fix step bookkeeping at startup
  if (state.step === "IDLE" && !state.cycleId) {
    state.cycleId = null;
    state.lastCycleStartedAt = null;
  }

  // Persist initial checkpoint state so restarts always have a baseline.
  writeStateAtomic(CHECKPOINT_PATH, state);

  const once = process.argv.includes("--once");

  // eslint-disable-next-line no-constant-condition
  while (true) {
    await runCycleOnce({ env, logger, db, state, checkpointWrite: checkpointWriteForAgents });

    if (once) break;

    const intervalMs = env.CYCLE_INTERVAL_MINUTES * 60_000;
    logger.info("Sleeping until next cycle", { intervalMinutes: env.CYCLE_INTERVAL_MINUTES });
    await sleepMs(intervalMs);
  }

  db.close();
}

main().catch((err) => {
  // If the process crashes, we still want last written checkpoint/state.json intact.
  console.error(err);
  process.exitCode = 1;
});
