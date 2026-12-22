from datetime import datetime
import pandas as pd
import streamlit as st

from db import get_connection, init_db

st.set_page_config(
    page_title= "NightShift Guardian - Morning Report",
    page_icon= "🌙",
    layout="wide",
)
def load_data()-> tuple[pd.DataFrame,pd.DataFrame]:
    """ Load jobs and timeline events from SQLite."""
    conn=get_connection()
    init_db(conn)
    jobs_df=pd.read_sql_query("SELECT * FROM jobs ORDER BY id ASC;", conn)
    events_df = pd.read_sql_query("SELECT * FROM timeline_events ORDER BY timestamp ASC;", conn)
    conn.close()
    return jobs_df, events_df

def compute_shift_duration(events_df: pd.DataFrame) -> str:
    """Compute human-readable shift duration from first to last event."""
    if len(events_df) < 2:
        return "0m"
    start = datetime.fromisoformat(str(events_df["timestamp"].iloc[0]).replace("Z", "+00:00"))
    end = datetime.fromisoformat(str(events_df["timestamp"].iloc[-1]).replace("Z", "+00:00"))
    total_minutes = max(0, int((end - start).total_seconds() // 60))
    hours, minutes = divmod(total_minutes, 60)
    return f"{hours}h {minutes:02d}m"

def format_hhmm(raw_ts: str) -> str:
    """Format an ISO or space-separated timestamp to HH:MM."""
    try:
        return datetime.fromisoformat(str(raw_ts).replace("Z", "+00:00")).strftime("%H:%M")
    except ValueError:
        return str(raw_ts)[-8:-3]
    
jobs_df, events_df = load_data()
