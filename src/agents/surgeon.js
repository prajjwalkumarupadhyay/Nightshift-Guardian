import path from "node:path";
import { fileURLToPath } from "node:url";
import { toBranchTimestamp } from "../lib/timestamps.js";
import { insertTimelineEvent } from "../lib/db.js";
import { runCommand, shortText } from "../lib/child_process.js";

function buildTirionPrompt({ issue, sonarProjectKey }) {
  const key = issue?.key ?? "<unknown>";
  const rule = issue?.rule ?? "<unknown rule>";
  const message = issue?.message ?? "<no message>";
  const component = issue?.component ?? "<unknown component>";

  // IMPORTANT: no mention of secrets; just instruct to fix the Sonar violation and add/update a pytest.
  return [
    "You are NightShift Surgeon. Your job:",
    `1) Fix the following unresolved SonarCloud issue in the repo (componentKey/issueKey): ${key}.`,
    `2) Ensure the fix includes an added or updated pytest test that would have caught the bug/regression.`,
    `3) Keep changes confined to the current branch; do not touch main beyond creating the branch earlier.`,
    "4) Prefer minimal, correct code changes.",
    "--- Issue details ---",
    `Sonar project key: ${sonarProjectKey}`,
    `Component: ${component}`,
    `Rule: ${rule}`,
    `Message: ${message}`,
    "---",
    "After making changes, ensure `pytest` passes on the branch.",
  ].join("\n");
}

export function createSurgeonAgentProcess({ env, logger, db, state, cycleId, checkpointWrite }) {
  return {
    name: "surgeon",
    duty: "Watchman Surgeon: create branch and use tirion to fix the selected Sonar issue + add/update pytest.",
    main: async () => {
      logger.info("[Surgeon] begin", { cycleId, step: state.step });

      const target = env.TARGET_REPO_DIR;
      if (!state.selectedIssue) {
        logger.warn("[Surgeon] missing selectedIssue; returning to IDLE");
        state.step = "IDLE";
        checkpointWrite(state);
        return;
      }

      // BRANCH_READY: ensure a branch exists.
      if (!state.branchName || state.step === "ISSUE_FOUND") {
        const branchName = `nightshift/fix-${toBranchTimestamp(new Date())}`;
        logger.info("[Surgeon] creating branch", { branchName });
        insertTimelineEvent(db, { agent: "Surgeon", level: "INFO", message: `Creating branch ${branchName} from main` });

        // Reset any previous local checkout state.
        const git1 = await runCommand({ command: "git", args: ["fetch", "--prune", "origin", "main"], cwd: target });
        if (git1.code !== 0) logger.warn("[Surgeon] git fetch failed", { stderr: shortText(git1.stderr, 300) });

        const git2 = await runCommand({ command: "git", args: ["checkout", "main"], cwd: target });
        if (git2.code !== 0) {
          // If main doesn't exist locally, try switching from origin/main.
          const git2b = await runCommand({ command: "git", args: ["checkout", "-B", "main", "origin/main"], cwd: target });
          if (git2b.code !== 0) throw new Error(`Unable to checkout main: ${shortText(git2.stderr || git2b.stderr, 500)}`);
        }

        const git3 = await runCommand({ command: "git", args: ["checkout", "-B", branchName, "main"], cwd: target });
        if (git3.code !== 0) throw new Error(`Unable to create branch: ${shortText(git3.stderr, 500)}`);

        state.branchName = branchName;
        state.step = "BRANCH_READY";
        checkpointWrite(state);
        insertTimelineEvent(db, { agent: "Surgeon", level: "INFO", message: `Branch ready: ${branchName}` });
      }

      if (state.step !== "BRANCH_READY" && state.step !== "ISSUE_FOUND") {
        // If resuming at BRANCH_READY or FIX_APPLIED, skip accordingly.
        if (state.step === "FIX_APPLIED") return;
      }

      // FIX_APPLIED: run tirion.
      if (state.step === "BRANCH_READY" || state.step === "ISSUE_FOUND") {
        const tirionPrompt = buildTirionPrompt({ issue: state.selectedIssue, sonarProjectKey: env.SONAR_TARGET_PROJECT_KEY });
        const args = [
          "--prompt",
          tirionPrompt,
          "-C",
          target,
          "--timeout",
          "300",
          "--ephemeral",
        ];

        logger.info("[Surgeon] running tirion", { branchName: state.branchName });
        insertTimelineEvent(db, { agent: "Surgeon", level: "INFO", message: `Running tirion on ${state.branchName}` });

        const res = await runCommand({ command: "tirion", args, cwd: target });
        if (res.code !== 0) {
          logger.error("[Surgeon] tirion failed", { code: res.code, stderr: shortText(res.stderr, 400) });
          insertTimelineEvent(db, { agent: "Surgeon", level: "WARN", message: `tirion failed (exit ${res.code}). Will retry on resume.` });
          throw new Error(`tirion failed with code ${res.code}`);
        }

        state.step = "FIX_APPLIED";
        checkpointWrite(state);
        insertTimelineEvent(db, { agent: "Surgeon", level: "INFO", message: `Fix applied on branch ${state.branchName}` });
        logger.info("[Surgeon] fix applied", { branchName: state.branchName });
      }
    },
  };
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
// Repo root (two levels up: src/agents -> src -> repo root)
const WORKSPACE_ROOT = path.resolve(__dirname, "../..");
