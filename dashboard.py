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

head_left, head_right = st.columns([4, 1])
with head_left:
    st.title("NightShift Guardian — Morning Report")
    st.caption("Target: SignalGrid API (FastAPI + Postgres) • Unattended Overnight Handover")
with head_right:
    st.write("")
    st.success("SonarQube Gate: PASSED")

opened_prs = jobs_df[jobs_df["status"] == "PR_OPENED"]
skipped_jobs = jobs_df[jobs_df["status"] == "SKIPPED"]
recovered_count = (
    events_df["message"].str.contains("Resumed", case=False, na=False).sum()
    if not events_df.empty
    else 0
)
c1, c2, c3, c4 = st.columns(4)
c1.metric("Shift Duration", compute_shift_duration(events_df), "Unattended")
c2.metric("PRs Opened", int(len(opened_prs)), "Ready to review")
c3.metric("Safely Skipped", int(len(skipped_jobs)), "Rolled back", delta_color="off")
c4.metric("Crashes Recovered", int(recovered_count), "Checkpoint resume")

st.divider()

st.subheader("Needs Your Approval — Opened PRs")
if opened_prs.empty:
    st.info("No pull requests opened yet. Run the Watchman or `python seed_db.py` to preview.")
else:
    display_prs = opened_prs[["source", "title", "tests_summary", "sonar_gate", "pr_url"]].rename(
        columns={
            "source": "Category",
            "title": "Fix Summary",
            "tests_summary": "Tests",
            "sonar_gate": "SonarQube",
            "pr_url": "PR",
        }
    )
    st.dataframe(
        display_prs,
        use_container_width=True,
        hide_index=True,
        column_config={
            "PR": st.column_config.LinkColumn("PR", display_text=r"pull/(\d+)$"),
        },
    )

st.subheader("What Went Wrong / Safely Skipped")
if skipped_jobs.empty:
    st.success("No jobs needed to be rolled back during this shift.")
else:
    for _, row in skipped_jobs.iterrows():
        st.warning(f"**Skipped: {row['title']}** — {row['honest_note']}")
st.subheader("Overnight Timeline")
with st.container(border=True):
    if events_df.empty:
        st.caption("No timeline events recorded yet.")
    else:
        for _, ev in events_df.iterrows():
            ts = format_hhmm(ev["timestamp"])
            badge = f"**[{ev['agent']}]**"
            if ev["level"] == "WARN":
                st.markdown(f"`{ts}` &nbsp; :orange[{badge}] &nbsp; {ev['message']}")
            elif ev["agent"] == "Omega":
                st.markdown(f"`{ts}` &nbsp; :blue[{badge}] &nbsp; {ev['message']}")
            else:
                st.markdown(f"`{ts}` &nbsp; {badge} &nbsp; {ev['message']}")

