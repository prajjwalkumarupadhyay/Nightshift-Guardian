# NightShift Guardian

An autonomous 3-agent **Omega** "Watchman" built with **Tirion** that monitors a FastAPI + PostgreSQL backend ([signalgrid-api](https://github.com/prajjwalkumarupadhyay/signalgrid-api)) overnight, fixes runtime errors, flaky tests, and SonarCloud issues on isolated branches using headless `tirion`, verifies every change with repeated `pytest` runs and SonarCloud's Quality Gate, and delivers a **Streamlit + SQLite Morning Report**.

## Architecture (Omega + Tirion + SonarCloud)

- **Watcher** (`src/agents/watcher.js`): Checks target API health, scans new bytes of `signalgrid.log` for errors/tracebacks, runs `pytest --count=5` to catch flaky tests, and queries SonarCloud for unresolved issues.
- **Surgeon** (`src/agents/surgeon.js`): Creates a `nightshift/fix-<timestamp>` branch from `main` and runs `tirion --prompt ... --ephemeral` headlessly to apply a minimal fix and add/update a `pytest` regression test.
- **Gatekeeper** (`src/agents/gatekeeper.js`): Runs `pytest --count=10` and checks the SonarCloud Quality Gate; only if both pass does it commit, push, and open a GitHub PR via `gh`—otherwise it safely rolls back the branch and records an honest `SKIPPED` note.
- **Crash-Safe Checkpointing** (`checkpoints/state.json`, `src/lib/checkpoints.js`): Persists step state (`IDLE` -> `ISSUE_FOUND` -> `BRANCH_READY` -> `FIX_APPLIED` -> `VERIFIED` -> `IDLE`) atomically so interrupted runs resume cleanly without redoing finished work.
- **Run Log & Morning Report**: Append-only log at `runs/night-shift.log` and SQLite database (`data/nightshift.db`) visualized by `dashboard.py`.

## Setup

1. Copy environment variables and configure your local values:

```bash
cp .env.example .env
```

Required variables in `.env`:
- `TARGET_REPO_DIR` (e.g. `../signalgrid-api`)
- `TARGET_API_URL` (e.g. `http://127.0.0.1:8000`)
- `SONAR_TOKEN`
- `SONAR_TARGET_PROJECT_KEY`
- `SONAR_SELF_PROJECT_KEY`
- `CYCLE_INTERVAL_MINUTES`

2. Install Node.js dependencies (`@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory`, `dotenv`):

```bash
npm install
```

3. Install Python dependencies for the Morning Report (`dashboard.py`) in your virtual environment:

```bash
pip install -r requirement.txt
```

4. Ensure the target repository has:
- Python `venv/bin/python` (or `.venv/bin/python`) with `pytest` and `pytest-repeat` (`--count=N`)
- Git remote `origin` configured
- Authenticated `gh` CLI and `tirion` CLI in `PATH`

## Running

### Syntax Check / Test

```bash
npm test
```

### Single Cycle

```bash
npm run start:once
# or
node src/index.js --once
```

### Continuous Overnight Loop

```bash
npm start
# or
node src/index.js
```

### Morning Report UI (Streamlit)

```bash
python -m streamlit run dashboard.py
```

## Pull-the-Plug Crash Recovery Test

To verify crash recovery mid-job:

1. Start a single cycle:
   ```bash
   node src/index.js --once
   ```
2. Interrupt the process with `Ctrl + C` right after `runs/night-shift.log` records `Checkpoint saved {"step":"BRANCH_READY", ...}`.
3. Inspect `checkpoints/state.json` (confirm `"step": "BRANCH_READY"`, `"branchName"`, and `"selectedIssue"` are preserved).
4. Restart:
   ```bash
   node src/index.js --once
   ```
   Omega skips Watcher and branch creation and resumes directly at `Surgeon` (`BRANCH_READY`) -> `Gatekeeper` -> PR creation.

## Verified 7h+ Unattended Shift Summary

- **Shift Log**: `runs/night-shift.log` (`2026-12-23 03:57:11` UTC to `2026-12-23 11:16:04` UTC — **7h 18m+**, 16 cycles).
- **Crash Recovery**: Interrupted at `04:30:27` UTC (`BRANCH_READY`), resumed at `04:32:03` UTC without repeating Watcher, and opened PR `#2`.
- **Results**: 4 autonomous PRs opened on `signalgrid-api` (`#1`–`#4`, passing `pytest` 10/10 + SonarCloud gate) and 1 Sonar issue safely rolled back (`SKIPPED`) when `pytest` verification failed.

## AI Tools Disclosure

- **Primary Coding Agent**: **Tirion** (used interactively to build/verify `Nightshift-Guardian` and invoked headlessly via `tirion --prompt` by the Surgeon agent).
- **Other AI Tools Used**: **GitHub Copilot** (model provider configured in Tirion) and **Antigravity / Gemini** (architecture planning, troubleshooting, and documentation assistance).

## License

MIT — see [LICENSE](LICENSE).
