import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

import { insertTimelineEvent, insertJob } from "../lib/db.js";
import { toSqliteTimestamp } from "../lib/timestamps.js";
import { pickPythonExecutable } from "../lib/python.js";
import { runCommand, shortText } from "../lib/child_process.js";

function sonarAuthHeader(token) {
  // SonarCloud uses Basic auth: user=<token>, password="".
  const basic = Buffer.from(`${token}:`, "utf8").toString("base64");
  return { Authorization: `Basic ${basic}` };
}

async function fetchJson(url, { headers, timeoutMs = 15000 } = {}) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers, signal: ac.signal });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`fetchJson failed: ${res.status} ${res.statusText} body=${text.slice(0, 500)}`);
    }
    return JSON.parse(text);
  } finally {
    clearTimeout(t);
  }
}

function pickTopIssue(issues) {
  if (!Array.isArray(issues) || issues.length === 0) return null;
  // Prefer higher severity when present.
  const order = { BLOCKER: 0, CRITICAL: 1, MAJOR: 2, MINOR: 3, INFO: 4 };
  const scored = issues
    .map((it) => {
      const sev = (it.severity || "INFO").toUpperCase();
      return { it, score: order[sev] ?? 9 };
    })
    .sort((a, b) => a.score - b.score);
  return scored[0].it;
}

function scanLogForNewErrors(logFilePath, offsetBytes) {
  if (!fs.existsSync(logFilePath)) {
    return { exists: false, matched: [], matchCount: 0, newOffsetBytes: offsetBytes ?? 0 };
  }

  const stat = fs.statSync(logFilePath);
  const size = stat.size;
  let start = Math.max(0, Number(offsetBytes ?? 0));
  if (start > size) start = 0;

  // Read only forward from the last processed byte offset.
  const maxBytes = 2_000_000; // per cycle chunk
  const remaining = size - start;
  const toRead = Math.max(0, Math.min(maxBytes, remaining));

  if (toRead === 0) {
    return { exists: true, matched: [], matchCount: 0, newOffsetBytes: size };
  }

  const fd = fs.openSync(logFilePath, "r");
  try {
    const buf = Buffer.alloc(toRead);
    fs.readSync(fd, buf, 0, toRead, start);
    const chunk = buf.toString("utf8");

    const regex = /(Traceback \(most recent call last\)[\s\S]*?\n\n|\bERROR\b[\s\S]*?$|\bException\b[\s\S]*?$|\bTraceback\b[\s\S]*?$)/gim;
    const matched = [];
    for (const m of chunk.matchAll(regex)) {
      if (m?.[0]) matched.push(m[0]);
      if (matched.length >= 5) break;
    }

    return {
      exists: true,
      matched,
      matchCount: matched.length,
      newOffsetBytes: start + toRead,
    };
  } finally {
    fs.closeSync(fd);
  }
}

function stableHashId(input) {
  return crypto.createHash("sha256").update(String(input), "utf8").digest("hex").slice(0, 12);
}

function hasHandledJobTitle(db, title) {
  const stmt = db.prepare("SELECT 1 FROM jobs WHERE status IN (?, ?) AND title=? LIMIT 1");
  const row = stmt.get("PR_OPENED", "SKIPPED", title);
  return Boolean(row);
}

export function createWatcherAgentProcess({ env, logger, db, state, cycleId, checkpointWrite }) {
  return {
    name: "watcher",
    duty: "Watchman Watcher: health checks, log scan, flaky test detection, SonarCloud unresolved issue selection.",
    main: async () => {
      logger.info("[Watcher] begin", { cycleId });

      if (state.step !== "IDLE" && state.step !== "ISSUE_FOUND") {
        logger.warn("[Watcher] called in unexpected checkpoint step; leaving state unchanged", { step: state.step });
        return;
      }

      // STEP: health check
      insertTimelineEvent(db, { agent: "Watcher", level: "INFO", message: `Checking ${env.TARGET_API_URL}/health` });
      let apiHealthy = false;
      try {
        const ac = new AbortController();
        const t = setTimeout(() => ac.abort(), 15000);
        try {
          const res = await fetch(`${env.TARGET_API_URL.replace(/\/$/, "")}/health`, { signal: ac.signal });
          apiHealthy = res.ok;
        } finally {
          clearTimeout(t);
        }
      } catch (e) {
        apiHealthy = false;
        logger.warn("[Watcher] health check failed", { error: String(e) });
      }
      insertTimelineEvent(db, {
        agent: "Watcher",
        level: apiHealthy ? "INFO" : "WARN",
        message: `API health: ${apiHealthy ? "healthy" : "unhealthy"}`,
      });

      // STEP: scan signalgrid.log (new chunk only) and persist byte offset
      const logPath = path.join(env.TARGET_REPO_DIR, "signalgrid.log");
      const logScan = scanLogForNewErrors(logPath, state.signalgridLogOffsetBytes ?? 0);
      state.signalgridLogOffsetBytes = logScan.newOffsetBytes;

      logger.info("[Watcher] log scan", { exists: logScan.exists, matchCount: logScan.matchCount, newOffsetBytes: logScan.newOffsetBytes });
      insertTimelineEvent(db, {
        agent: "Watcher",
        level: logScan.matchCount > 0 ? "WARN" : "INFO",
        message: `signalgrid.log new errors/tracebacks in chunk: ${logScan.matchCount}`,
      });

      // STEP: run pytest --count=5
      const python = pickPythonExecutable(env.TARGET_REPO_DIR);
      logger.info("[Watcher] running pytest --count=5", { python });
      insertTimelineEvent(db, { agent: "Watcher", level: "INFO", message: `Running pytest --count=5 using ${python}` });
      const pytest = await runCommand({
        command: python,
        args: ["-m", "pytest", "--count=5"],
        cwd: env.TARGET_REPO_DIR,
      });

      const testsOk = pytest.code === 0;
      const testsSummary = testsOk ? "5/5 passed" : `pytest failed (exit code ${pytest.code})`;
      logger.info("[Watcher] pytest result", { code: pytest.code });
      insertTimelineEvent(db, { agent: "Watcher", level: testsOk ? "INFO" : "WARN", message: `Watcher pytest: ${testsSummary}` });

      // Decide the selected issue in the required priority order:
      //  1) new error/traceback in signalgrid.log
      //  2) failing or flaky tests from pytest --count=5
      //  3) unresolved SonarCloud issues (skipping ones already present in jobs as PR_OPENED/SKIPPED)

      const combinedPytestOutput = `${pytest.stdout || ""}\n${pytest.stderr || ""}`;
      const flakyIndicator = /flaky|Fla(k|c)y|rerun|re-run|retries|RERUN/i;
      const testsFlakyDetected = testsOk ? flakyIndicator.test(combinedPytestOutput) : false;

      let selectedIssue = null;
      let issueTitle = null;
      let issueSource = null;
      let sonarSummary = null;

      // Priority 1: new log errors/tracebacks
      if (logScan.matchCount > 0) {
        const snippet = shortText(logScan.matched[0], 2500);
        const logId = stableHashId(snippet);
        const candidateTitle = `Log error detected (${logId})`;

        if (!hasHandledJobTitle(db, candidateTitle)) {
          selectedIssue = {
            key: `LOG-${logId}`,
            rule: "signalgrid.log error/traceback",
            message: snippet,
            component: "signalgrid.log",
            severity: "ERROR",
          };
          issueTitle = candidateTitle;
          issueSource = "Watcher";
        } else {
          insertTimelineEvent(db, {
            agent: "Watcher",
            level: "INFO",
            message: `Skipping already-handled log error (${candidateTitle})`,
          });
        }
      }

      // Priority 2: failing or flaky pytest
      if (!selectedIssue && (!testsOk || testsFlakyDetected)) {
        const snippet = shortText(pytest.stderr || pytest.stdout || testsSummary, 2500);
        const pytestId = stableHashId(snippet + `|exit=${pytest.code}|flaky=${testsFlakyDetected}`);
        const candidateTitle = testsFlakyDetected ? `Possible flaky tests (${pytestId})` : `Pytest failed (exit code ${pytest.code}) (${pytestId})`;

        if (!hasHandledJobTitle(db, candidateTitle)) {
          selectedIssue = {
            key: `PYTEST-${pytestId}`,
            rule: testsFlakyDetected ? "pytest possible flakiness" : "pytest failure",
            message: snippet,
            component: "pytest",
            severity: testsFlakyDetected ? "MAJOR" : "CRITICAL",
          };
          issueTitle = candidateTitle;
          issueSource = "Watcher";
        } else {
          insertTimelineEvent(db, {
            agent: "Watcher",
            level: "INFO",
            message: `Skipping already-handled pytest failure (${candidateTitle})`,
          });
        }
      }

      // Priority 3: Sonar unresolved issues
      if (!selectedIssue) {
        insertTimelineEvent(db, { agent: "Watcher", level: "INFO", message: "Querying SonarCloud unresolved issues" });

        let issues = [];
        try {
          const url = `https://sonarcloud.io/api/issues/search?componentKeys=${encodeURIComponent(env.SONAR_TARGET_PROJECT_KEY)}&resolved=false&ps=100`;
          const json = await fetchJson(url, { headers: sonarAuthHeader(env.SONAR_TOKEN), timeoutMs: 20000 });
          issues = json?.issues ?? [];
        } catch (e) {
          logger.error("[Watcher] sonar issues query failed", { error: String(e) });
          insertTimelineEvent(db, { agent: "Watcher", level: "WARN", message: `Sonar query failed: ${String(e).slice(0, 300)}` });

          // No reliable issue selection: return IDLE (clear cycle-related fields so the next cycle is fresh).
          state.selectedIssue = null;
          state.sonarIssuesSummary = { error: String(e) };
          state.branchName = null;
          state.prUrl = null;
          state.honestNote = null;
          state.testsSummary = null;
          state.sonarGate = null;
          state.jobId = null;
          state.issueTitle = null;
          state.cycleId = null;
          state.lastCycleStartedAt = null;
          state.step = "IDLE";
          checkpointWrite(state);
          return;
        }

        function sonarKeyFromTitle(title) {
          const m = String(title || "").match(/^Sonar issue\s+(\S+)/);
          return m ? m[1] : null;
        }

        // Find Sonar keys already handled in prior cycles.
        const existing = db
          .prepare("SELECT status, title FROM jobs WHERE status IN (?, ?)")
          .all("PR_OPENED", "SKIPPED");
        const usedSonarKeys = new Set(
          existing
            .map((r) => sonarKeyFromTitle(r.title))
            .filter(Boolean),
        );

        const remainingIssues = issues.filter((it) => it?.key && !usedSonarKeys.has(it.key));
        const topIssue = pickTopIssue(remainingIssues);

        if (!topIssue) {
          logger.info("[Watcher] no eligible unresolved Sonar issues found; setting IDLE");
          insertTimelineEvent(db, { agent: "Watcher", level: "INFO", message: "No eligible unresolved Sonar issues found." });

          state.branchName = null;
          state.prUrl = null;
          state.honestNote = null;
          state.testsSummary = null;
          state.sonarGate = null;
          state.jobId = null;
          state.issueTitle = null;
          state.cycleId = null;
          state.lastCycleStartedAt = null;
          state.step = "IDLE";
          checkpointWrite(state);
          return;
        }

        selectedIssue = topIssue;
        issueTitle = `Sonar issue ${topIssue.key}`;
        issueSource = "SonarCloud";
        sonarSummary = { total: issues.length, remaining: remainingIssues.length, picked: topIssue.key };
      }


      // Insert job row once per cycle.
      if (!state.jobId) {
        const startedAt = toSqliteTimestamp(new Date());
        const jobId = insertJob(db, { startedAt, source: issueSource, title: issueTitle });
        state.jobId = jobId;
      }

      state.cycleId = cycleId;
      state.lastCycleStartedAt = state.lastCycleStartedAt ?? toSqliteTimestamp(new Date());
      state.selectedIssue = selectedIssue;
      state.sonarIssuesSummary = sonarSummary;
      state.issueTitle = issueTitle;
      state.step = "ISSUE_FOUND";

      checkpointWrite(state);
      logger.info("[Watcher] selected issue", { selectedKey: selectedIssue.key, step: state.step });
      insertTimelineEvent(db, {
        agent: "Watcher",
        level: "INFO",
        message: `Selected issue ${selectedIssue.key} rule=${selectedIssue.rule} (${testsSummary})`,
      });

      return { pickedIssueKey: selectedIssue.key, testsSummary };
    },
  };
}
