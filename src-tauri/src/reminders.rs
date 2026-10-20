//! Reminders consume committed AppState; their ledger never edits task data.
use crate::storage::AppState;
use chrono::{DateTime, Local, NaiveDateTime, TimeZone, Utc};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs::{self, File},
    io::{Read, Write},
    path::PathBuf,
};

const CATCHUP_MS: i64 = 24 * 60 * 60 * 1000;
const MAX_LEDGER_BYTES: u64 = 16 * 1024 * 1024;
const LEDGER_ERROR: &str = "提醒去重记录不可用，已暂停提醒以避免重复；请检查应用数据目录权限。";

#[derive(Clone, Serialize, Debug, PartialEq, Eq)]
pub struct Reminder {
    pub id: String,
    pub title: String,
    pub kind: String,
    pub at: String,
}
struct Candidate {
    payload: Reminder,
    due: i64,
    key: String,
}

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Ledger {
    version: u32,
    delivered: BTreeMap<String, i64>,
}

pub struct Scheduler {
    path: PathBuf,
    ledger: Ledger,
}

impl Scheduler {
    pub fn open(dir: PathBuf) -> Result<Self, String> {
        let path = dir.join("reminders-ledger.json");
        let ledger = match fs::symlink_metadata(&path) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ledger {
                version: 1,
                delivered: BTreeMap::new(),
            },
            Err(_) => return Err(LEDGER_ERROR.into()),
            Ok(meta) => {
                if !meta.is_file() || meta.file_type().is_symlink() || meta.len() > MAX_LEDGER_BYTES
                {
                    return Err(LEDGER_ERROR.into());
                }
                let mut bytes = Vec::new();
                File::open(&path)
                    .and_then(|f| f.take(MAX_LEDGER_BYTES + 1).read_to_end(&mut bytes))
                    .map_err(|_| LEDGER_ERROR)?;
                if bytes.len() as u64 > MAX_LEDGER_BYTES {
                    return Err(LEDGER_ERROR.into());
                }
                let ledger: Ledger = serde_json::from_slice(&bytes).map_err(|_| LEDGER_ERROR)?;
                if ledger.version != 1 || ledger.delivered.len() > 40000 {
                    return Err(LEDGER_ERROR.into());
                }
                ledger
            }
        };
        Ok(Self { path, ledger })
    }

    pub fn tick(
        &mut self,
        state: &AppState,
        now_ms: i64,
        deliver: impl FnMut(&Reminder) -> Result<(), String>,
    ) -> Result<usize, String> {
        self.tick_in_zone(state, now_ms, &Local, deliver)
    }

    fn tick_in_zone<T: TimeZone>(
        &mut self,
        state: &AppState,
        now_ms: i64,
        zone: &T,
        mut deliver: impl FnMut(&Reminder) -> Result<(), String>,
    ) -> Result<usize, String> {
        let mut due: Vec<_> = candidates(state, zone)
            .into_iter()
            .filter(|c| {
                c.due <= now_ms
                    && c.due >= now_ms.saturating_sub(CATCHUP_MS)
                    && !self.ledger.delivered.contains_key(&c.key)
            })
            .collect();
        due.sort_by(|a, b| a.due.cmp(&b.due).then(a.key.cmp(&b.key)));
        due.truncate(64);
        if due.is_empty() {
            return Ok(0);
        }
        let mut next = self.ledger.clone();
        // Keep two days of keys; reminders older than one day cannot be delivered.
        next.delivered
            .retain(|_, at| *at >= now_ms.saturating_sub(CATCHUP_MS * 2));
        for candidate in &due {
            next.delivered.insert(candidate.key.clone(), candidate.due);
        }
        if next.delivered.len() > 40000 {
            return Err(LEDGER_ERROR.into());
        }
        // Durable claim BEFORE delivery gives at-most-once behavior across restarts.
        // A crash between this write and OS delivery can miss a notice, never replay it.
        self.persist(&next)?;
        self.ledger = next;
        let mut failure = None;
        for candidate in &due {
            if let Err(error) = deliver(&candidate.payload) {
                failure.get_or_insert(error);
            }
        }
        if let Some(error) = failure {
            return Err(error);
        }
        Ok(due.len())
    }

    fn persist(&self, ledger: &Ledger) -> Result<(), String> {
        if let Ok(meta) = fs::symlink_metadata(&self.path) {
            if !meta.is_file() || meta.file_type().is_symlink() {
                return Err(LEDGER_ERROR.into());
            }
        }
        let parent = self.path.parent().ok_or(LEDGER_ERROR)?;
        let bytes = serde_json::to_vec(ledger).map_err(|_| LEDGER_ERROR)?;
        if bytes.len() as u64 > MAX_LEDGER_BYTES {
            return Err(LEDGER_ERROR.into());
        }
        let mut temp = tempfile::NamedTempFile::new_in(parent).map_err(|_| LEDGER_ERROR)?;
        temp.write_all(&bytes)
            .and_then(|_| temp.as_file().sync_all())
            .map_err(|_| LEDGER_ERROR)?;
        temp.persist(&self.path).map_err(|_| LEDGER_ERROR)?;
        #[cfg(unix)]
        File::open(parent)
            .and_then(|f| f.sync_all())
            .map_err(|_| LEDGER_ERROR)?;
        Ok(())
    }
}

fn candidate(id: &str, title: &str, kind: &str, due: i64) -> Option<Candidate> {
    let at = DateTime::<Utc>::from_timestamp_millis(due)?.to_rfc3339();
    // JSON tuple avoids collisions even when domain IDs contain separators.
    let key = serde_json::to_string(&(kind, id, due)).ok()?;
    Some(Candidate {
        payload: Reminder {
            id: id.into(),
            title: title.into(),
            kind: kind.into(),
            at,
        },
        due,
        key,
    })
}

fn candidates<T: TimeZone>(state: &AppState, zone: &T) -> Vec<Candidate> {
    let tasks = state
        .tasks
        .iter()
        .filter(|task| !task.done)
        .filter_map(|task| {
            let due = DateTime::parse_from_rfc3339(task.reminder_at.as_deref()?)
                .ok()?
                .timestamp_millis();
            candidate(&task.id, &task.title, "task", due)
        });
    let schedules = state
        .schedules
        .iter()
        .filter(|schedule| !schedule.done)
        .filter_map(|schedule| {
            let minutes = schedule.reminder_minutes?;
            let start = NaiveDateTime::parse_from_str(&schedule.start, "%Y-%m-%dT%H:%M").ok()?;
            // Ambiguous DST times consistently choose the earliest occurrence; a local
            // time in a DST gap has no instant and is skipped rather than guessed.
            let due = zone
                .from_local_datetime(&start)
                .earliest()?
                .timestamp_millis()
                .checked_sub(i64::from(minutes) * 60 * 1000)?;
            candidate(&schedule.id, &schedule.title, "schedule", due)
        });
    tasks.chain(schedules).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    fn state() -> AppState {
        serde_json::from_value(json!({"version":2,"sample":false,"projects":[{"id":"p","name":"项目","color":"blue"}],
            "tasks":[{"id":"t","title":"任务","project":"p","priority":"normal","date":"2026-10-14","time":"","notes":"","done":false,"created":1,"completedAt":null,"reminderAt":"2026-10-14T10:00:00Z"}],
            "schedules":[{"id":"s","title":"日程","start":"2026-10-14T11:00","end":"2026-10-14T12:00","notes":"","reminderMinutes":60,"done":false,"created":1}]
        })).unwrap()
    }
    fn now() -> i64 {
        DateTime::parse_from_rfc3339("2026-10-14T10:00:00Z")
            .unwrap()
            .timestamp_millis()
    }

    #[test]
    fn exact_due_and_restart_dedup_for_both_kinds() {
        let dir = tempfile::tempdir().unwrap();
        let mut scheduler = Scheduler::open(dir.path().into()).unwrap();
        let mut delivered = Vec::new();
        assert_eq!(
            scheduler
                .tick_in_zone(&state(), now() - 1, &Utc, |r| {
                    delivered.push(r.clone());
                    Ok(())
                })
                .unwrap(),
            0
        );
        assert_eq!(
            scheduler
                .tick_in_zone(&state(), now(), &Utc, |r| {
                    delivered.push(r.clone());
                    Ok(())
                })
                .unwrap(),
            2
        );
        assert_eq!(
            delivered
                .iter()
                .map(|r| r.kind.as_str())
                .collect::<Vec<_>>(),
            vec!["schedule", "task"]
        );
        let mut restarted = Scheduler::open(dir.path().into()).unwrap();
        assert_eq!(
            restarted
                .tick_in_zone(&state(), now() + 1000, &Utc, |_| panic!("duplicate"))
                .unwrap(),
            0
        );
        assert_eq!(
            serde_json::to_value(&delivered[0])
                .unwrap()
                .as_object()
                .unwrap()
                .len(),
            4
        );
    }

    #[test]
    fn catchup_boundary_done_deleted_and_rescheduled() {
        let dir = tempfile::tempdir().unwrap();
        let mut scheduler = Scheduler::open(dir.path().into()).unwrap();
        assert_eq!(
            scheduler
                .tick_in_zone(&state(), now() + CATCHUP_MS + 1, &Utc, |_| panic!(
                    "too old"
                ))
                .unwrap(),
            0
        );
        let mut data = state();
        data.tasks[0].done = true;
        data.schedules.clear();
        assert_eq!(
            scheduler
                .tick_in_zone(&data, now(), &Utc, |_| panic!("done/deleted"))
                .unwrap(),
            0
        );
        assert_eq!(
            scheduler
                .tick_in_zone(&state(), now() + CATCHUP_MS, &Utc, |_| Ok(()))
                .unwrap(),
            2
        );
        let mut data = state();
        data.tasks[0].reminder_at = Some("2026-10-15T10:00:00Z".into());
        assert_eq!(
            scheduler
                .tick_in_zone(&data, now() + CATCHUP_MS, &Utc, |_| Ok(()))
                .unwrap(),
            1
        );
    }

    #[test]
    fn failures_are_deduplicated_and_ledger_errors_prevent_delivery() {
        let dir = tempfile::tempdir().unwrap();
        let mut scheduler = Scheduler::open(dir.path().into()).unwrap();
        assert!(scheduler
            .tick_in_zone(&state(), now(), &Utc, |_| Err(
                "mock delivery failure".into()
            ))
            .is_err());
        let mut restarted = Scheduler::open(dir.path().into()).unwrap();
        assert_eq!(
            restarted
                .tick_in_zone(&state(), now(), &Utc, |_| panic!("duplicate after failure"))
                .unwrap(),
            0
        );
        let other = tempfile::tempdir().unwrap();
        let mut blocked = Scheduler::open(other.path().into()).unwrap();
        fs::create_dir(&blocked.path).unwrap();
        assert!(blocked
            .tick_in_zone(&state(), now(), &Utc, |_| panic!(
                "ledger must commit first"
            ))
            .is_err());
        fs::write(dir.path().join("reminders-ledger.json"), b"corrupt").unwrap();
        assert!(Scheduler::open(dir.path().into()).is_err());
    }

    #[test]
    fn local_timezone_and_null_reminders() {
        let mut data = state();
        let zone = chrono::FixedOffset::east_opt(8 * 3600).unwrap();
        let items = candidates(&data, &zone);
        assert_eq!(
            items
                .iter()
                .find(|r| r.payload.kind == "schedule")
                .unwrap()
                .due,
            now() - 8 * 3600 * 1000
        );
        data.tasks[0].reminder_at = None;
        data.schedules[0].reminder_minutes = None;
        assert!(candidates(&data, &Utc).is_empty());
    }
}
