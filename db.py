import sqlite3
from pathlib import Path

DB_PATH=Path(__file__).resolve().parent / "data"/"nightshift.db"

def get_connection(db_path: Path = DB_PATH) -> sqlite3.Connection:
    """Open a WAL-mode SQLite connection so Omega and Streamlit can run together."""
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(db_path, isolation_level=None)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL;")
    return conn

def init_db(conn: sqlite3.Connection) -> None:
    """Create the jobs and timeline_events tables if they do not exist."""
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS jobs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            started_at TEXT NOT NULL,
            finished_at TEXT,
            source TEXT NOT NULL,
            title TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'PENDING',
            tests_summary TEXT,
            sonar_gate TEXT,
            pr_url TEXT,
            honest_note TEXT
        ) STRICT;
        """)
    conn.execute("""
        CREATE TABLE IF NOT EXISTS timeline_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            timestamp TEXT NOT NULL,
            agent TEXT NOT NULL,
            level TEXT NOT NULL DEFAULT 'INFO',
            message TEXT NOT NULL
        ) STRICT;
        """)
    