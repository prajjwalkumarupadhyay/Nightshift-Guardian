import { insertTimelineEvent, updateJobOnFinish } from "../lib/db.js";
import { runCommand, shortText } from "../lib/child_process.js";
import { pickPythonExecutable } from "../lib/python.js";

function sonarAuthHeader(token) {
  const basic = Buffer.from(`${token}:`, "utf8").toString("base64");
  return { Authorization: `Basic ${basic}` };
}

async function fetchJson(url, { headers, timeoutMs = 20000 } = {}) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers, signal: ac.signal });
    const text = await res.text();
    if (!res.ok) throw new Error(`fetchJson failed: ${res.status} ${res.statusText} body=${text.slice(0, 500)}`);
    return JSON.parse(text);
  } finally {
    clearTimeout(t);
  }
}

async function sonarQualityGate({ sonarToken, projectKey }) {
  const url = `https://sonarcloud.io/api/qualitygates/project_status?projectKey=${encodeURIComponent(projectKey)}`;
  const json = await fetchJson(url, { headers: sonarAuthHeader(sonarToken) });
  const status = json?.projectStatus?.status;
  const gate = status === "OK" || status === "NONE" ? "PASSED" : status ?? "UNKNOWN";
  return { raw: json, status, gate };
}

function honestSkipNote({ testsOk, qualityGateOk, testsSummary, sonarGate }) {
  const parts = [];
  parts.push(`tests ${testsOk ? "passed" : "did not pass"}: ${testsSummary}`);
  parts.push(`sonar quality gate ${qualityGateOk ? "passed" : "failed"}: ${sonarGate}`);
  return `Verification failed; branch rolled back. ${parts.join(" | ")}`;
}

export function createGatekeeperAgentProcess({ env, logger, db, state, cycleId, checkpointWrite }) {
  return {
    name: "gatekeeper",
    duty: "Watchman Gatekeeper: verify tests + Sonar quality gate; only then commit/push + open PR; else rollback branch.",
    main: async () => {
      logger.info("[Gatekeeper] begin", { cycleId, step: state.step });

      if (state.step !== "FIX_APPLIED") {
        logger.warn("[Gatekeeper] called in unexpected checkpoint step; leaving state unchanged", { step: state.step });
        return;
      }

      const target = env.TARGET_REPO_DIR;
      const branchName = state.branchName;
      if (!branchName) throw new Error("Gatekeeper missing branchName");

      // If the job is already finished in SQLite (e.g. we crashed after updating it but before
      // the checkpoint step flipped), avoid repeating side effects.
      const jobRow = db.prepare("SELECT id, status, tests_summary, sonar_gate, pr_url, honest_note, finished_at FROM jobs WHERE id=?").get(state.jobId);
      if (jobRow && jobRow.finished_at && jobRow.status && jobRow.status !== "PENDING") {
        state.testsSummary = jobRow.tests_summary;
        state.sonarGate = jobRow.sonar_gate;
        state.prUrl = jobRow.pr_url;
        state.honestNote = jobRow.honest_note;
        state.step = "VERIFIED";
        checkpointWrite(state);
        insertTimelineEvent(db, { agent: "Gatekeeper", level: "INFO", message: `Resuming from checkpoint with already-finished job status=${jobRow.status}; skipping verification work.` });
        return;
      }

      // Run pytest --count=10
      const python = pickPythonExecutable(target);
      insertTimelineEvent(db, { agent: "Gatekeeper", level: "INFO", message: `Running pytest --count=10 using ${python}` });
      const pytest = await runCommand({ command: python, args: ["-m", "pytest", "--count=10"], cwd: target });
      const testsOk = pytest.code === 0;
      const testsSummary = testsOk ? "10/10 passed" : `pytest failed (exit code ${pytest.code})`;

      // Sonar quality gate
      let qualityGateOk = false;
      let sonarGate = "UNKNOWN";
      try {
        insertTimelineEvent(db, { agent: "Gatekeeper", level: "INFO", message: "Checking SonarCloud quality gate" });
        const qg = await sonarQualityGate({ sonarToken: env.SONAR_TOKEN, projectKey: env.SONAR_TARGET_PROJECT_KEY });
        qualityGateOk = qg.status === "OK" || qg.status === "NONE";
        sonarGate = qg.gate;
      } catch (e) {
        qualityGateOk = false;
        sonarGate = "FAILED";
        logger.warn("[Gatekeeper] Sonar quality gate check failed", { error: String(e) });
        insertTimelineEvent(db, { agent: "Gatekeeper", level: "WARN", message: `Quality gate check failed: ${String(e).slice(0, 300)}` });
      }

      const jobId = state.jobId;
      if (!jobId) throw new Error("Gatekeeper missing jobId in checkpoint");

      if (testsOk && qualityGateOk) {
        insertTimelineEvent(db, { agent: "Gatekeeper", level: "INFO", message: "Verification PASSED (tests + Sonar gate)" });

        // Commit/push (only if there are changes)
        const status = await runCommand({ command: "git", args: ["status", "--porcelain"], cwd: target });
        const hasChanges = status.stdout.trim().length > 0;
        if (hasChanges) {
          await runCommand({ command: "git", args: ["add", "-A"], cwd: target });
          const msg = `NightShift: fix Sonar issue ${state.selectedIssue?.key ?? "<unknown>"}`;
          const commit = await runCommand({ command: "git", args: ["commit", "-m", msg], cwd: target });
          if (commit.code !== 0) {
            // Commit may already exist or fail; continue only if there are no diffs.
            logger.warn("[Gatekeeper] git commit failed", { code: commit.code, stderr: shortText(commit.stderr, 300) });
          }
        }

        // Push
        const push = await runCommand({ command: "git", args: ["push", "-u", "origin", branchName], cwd: target });
        if (push.code !== 0) throw new Error(`git push failed: ${shortText(push.stderr, 500)}`);

        // PR create
        const title = `NightShift: ${state.selectedIssue?.key ?? "Fix"}`;
        const body = [
          "Automated overnight Watchman run.",
          "",
          `- Sonar issue: ${state.selectedIssue?.key ?? "n/a"}`,
          `- Tests: ${testsSummary}`,
          `- Sonar quality gate: ${sonarGate}`,
          "",
          "Opened by NightShift Guardian.",
        ].join("\n");

        const prCreate = await runCommand({
          command: "gh",
          args: [
            "pr",
            "create",
            "--head",
            branchName,
            "--base",
            "main",
            "--title",
            title,
            "--body",
            body,
          ],
          cwd: target,
        });

        if (prCreate.code !== 0) throw new Error(`gh pr create failed: ${shortText(prCreate.stderr, 500)}`);

        const prUrlMatch = prCreate.stdout.match(/https?:\/\/[^\s]+/);
        const prUrl = prUrlMatch ? prUrlMatch[0] : prCreate.stdout.trim().split("\n").pop();

        updateJobOnFinish(db, jobId, {
          status: "PR_OPENED",
          testsSummary,
          sonarGate: sonarGate === "PASSED" ? "PASSED" : sonarGate,
          prUrl,
          honestNote: "Verification passed (pytest + Sonar gate). Pushed branch and opened PR.",
        });

        state.prUrl = prUrl;
        state.testsSummary = testsSummary;
        state.sonarGate = sonarGate;
        state.honestNote = "Verification passed (pytest + Sonar gate). Pushed branch and opened PR.";

        state.step = "VERIFIED";
        checkpointWrite(state);
        insertTimelineEvent(db, { agent: "Gatekeeper", level: "INFO", message: `PR opened: ${prUrl}` });
        return;
      }

      // Verification failed => rollback branch and record SKIPPED
      insertTimelineEvent(db, { agent: "Gatekeeper", level: "WARN", message: "Verification failed; rolling back branch" });

      const note = honestSkipNote({
        testsOk,
        qualityGateOk,
        testsSummary,
        sonarGate,
      });

      updateJobOnFinish(db, jobId, {
        status: "SKIPPED",
        testsSummary,
        sonarGate,
        prUrl: null,
        honestNote: note,
      });

      // Clean rollback on branch
      // Leave main untouched: reset hard before checkout main, then delete local branch.
      await runCommand({ command: "git", args: ["reset", "--hard"], cwd: target });
      const checkoutMain = await runCommand({ command: "git", args: ["checkout", "main"], cwd: target });
      if (checkoutMain.code !== 0) {
        await runCommand({ command: "git", args: ["checkout", "-B", "main", "origin/main"], cwd: target });
      }
      await runCommand({ command: "git", args: ["branch", "-D", branchName], cwd: target });

      state.testsSummary = testsSummary;
      state.sonarGate = sonarGate;
      state.honestNote = note;

      state.step = "VERIFIED";
      checkpointWrite(state);
      insertTimelineEvent(db, { agent: "Gatekeeper", level: "WARN", message: `SKIPPED: ${note}` });
    },
  };
}
