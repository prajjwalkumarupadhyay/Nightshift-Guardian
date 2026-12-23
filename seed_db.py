from db import get_connection, init_db

def seed_sample_data() -> None:
    """Reset and insert sample NightShift data for testing the Morning Report UI."""
    conn = get_connection()
    init_db(conn)
    conn.execute("DELETE FROM jobs;")
    conn.execute("DELETE FROM timeline_events;")
    sample_jobs=[
            (
            "2026-12-23 02:45:00",
            "2026-12-23 03:25:00",
            "Flaky Test",
            "Fix Postgres collision in test_signal_update",
            "PR_OPENED",
            "7/10 -> 10/10",
            "PASSED",
            "https://github.com/example/signalgrid-api/pull/15",
            "Isolated test intersection IDs per test run; survived 03:12 AM crash at step 4/5.",
        ),
        (
            "2026-12-23 04:00:00",
            "2026-12-23 04:40:00",
            "SonarQube",
            "DB retry helper refactor",
            "SKIPPED",
            "6/10 -> 6/10",
            "FAILED",
            None,
            "pytest failed twice after patch. Branch discarded safely; main branch untouched.",
        ),
        (
            "2026-12-23 05:10:00",
            "2026-12-23 05:47:00",
            "SonarQube",
            "Simplify compute_signal_plan complexity",
            "PR_OPENED",
            "10/10 -> 10/10",
            "PASSED",
            "https://github.com/example/signalgrid-api/pull/16",
            "Extracted lane scoring helper to reduce cognitive complexity.",
        ),
    ]
    conn.executemany(
        """
        INSERT INTO jobs (
            started_at, finished_at, source, title, status,
            tests_summary, sonar_gate, pr_url, honest_note
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?);
        """,
        sample_jobs,
    )
    sample_events = [
        ("2026-12-22 23:30:00", "System", "INFO", "NightShift started — watching SignalGrid API"),
        ("2026-12-23 02:14:00", "Watcher", "INFO", "Found ZeroDivisionError in SignalGrid logs"),
        ("2026-12-23 03:12:00", "System", "WARN", "Process stopped mid-job (Pull-the-plug)"),
        ("2026-12-23 03:13:00", "Omega", "INFO", "Resumed from Checkpoint Step 4/5 — no repeated work"),
        ("2026-12-23 04:40:00", "Gatekeeper", "WARN", "Skipped DB retry helper refactor after 2 failed verifications"),
        ("2026-12-23 05:47:00", "Gatekeeper", "INFO", "PR #16 opened — SonarQube PASSED"),
    ]

    conn.executemany(
        "INSERT INTO timeline_events (timestamp, agent, level, message) VALUES (?, ?, ?, ?);",
        sample_events,
    )
    conn.close()
    print("Seeded sample jobs and timeline events into data/nightshift.db")
if __name__ == "__main__":
    seed_sample_data()