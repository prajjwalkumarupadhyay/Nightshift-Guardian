# NightShift Guardian

Overnight automation that watches a target repository, applies safe fixes, and opens a PR only when both tests and SonarCloud quality gates pass.

## What you get

- A 3-agent Omega “Watchman” workflow:
  - **Watcher**: health checks, scans logs, runs `pytest --count=5`, and selects 1 unresolved SonarCloud issue.
  - **Surgeon**: creates a branch and runs `tirion` headlessly to fix the issue and add/update a pytest test.
  - **Gatekeeper**: runs `pytest --count=10` + SonarCloud quality gate; only then commits/pushes and opens a PR (otherwise rolls the branch back).
- Resumable checkpoints: `checkpoints/state.json`
- Append-only run log: `runs/night-shift.log`
- SQLite reporting: `data/nightshift.db` (uses the existing tables/columns created by `db.py`)

## Setup

1) Copy environment variables:

```bash
cp .env.example .env
```

Ensure these are set:

- `TARGET_REPO_DIR`
- `TARGET_API_URL`
- `SONAR_TOKEN`
- `SONAR_TARGET_PROJECT_KEY`
- `CYCLE_INTERVAL_MINUTES`

2) Node.js dependencies (Omega + dotenv):

```bash
npm install
```

> Note: this installs only `@future-agi/omega-*` and `dotenv` (no `@omega/*` packages).

3) Ensure your target repository has:

- A Python `venv/bin/python` or `.venv/bin/python` (or `python3` on PATH)
- `pytest` runnable with `--count=N`
- Git remote configured as `origin`
- `gh` available for PR creation
- `tirion` available in PATH

## Run

### One cycle (recommended for testing)

```bash
npm run start:once
# or
node src/index.js --once
```

### Continuous overnight loop

```bash
npm start
# or
node src/index.js
```

## UI

The existing Streamlit dashboard reads from `data/nightshift.db`.

```bash
python -m streamlit run dashboard.py
```

## Notes on SonarCloud

- Unresolved issue selection uses:
  - `https://sonarcloud.io/api/issues/search?componentKeys=${SONAR_TARGET_PROJECT_KEY}&resolved=false`
- Quality gate check uses SonarCloud project status:
  - `https://sonarcloud.io/api/qualitygates/project_status?projectKey=${SONAR_TARGET_PROJECT_KEY}`
