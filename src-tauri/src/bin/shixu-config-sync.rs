//! Private stdio bridge for Electron. AF_UNIX is owned by ai-config-sync on every OS.
use ai_config_sync::{ConfigAdapter, Result, SyncOptions};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io::{BufRead, Read, Write},
    sync::{
        atomic::{AtomicU64, Ordering},
        mpsc, Arc, Mutex,
    },
    time::Duration,
};

type Pending = Arc<Mutex<HashMap<u64, mpsc::Sender<Value>>>>;
fn send(value: &Value) -> Result<()> {
    let mut out = std::io::stdout().lock();
    serde_json::to_writer(&mut out, value).map_err(|_| "SYNC_BRIDGE_UNAVAILABLE")?;
    out.write_all(b"\n")
        .and_then(|_| out.flush())
        .map_err(|_| "SYNC_BRIDGE_UNAVAILABLE".into())
}
struct ElectronAdapter {
    pending: Pending,
    sequence: Arc<AtomicU64>,
    config_id: &'static str,
}
impl ElectronAdapter {
    fn request(&self, action: &str, value: Value, expected: &str) -> Result<Value> {
        let id = self.sequence.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = mpsc::channel();
        self.pending.lock().map_err(|_| "SYNC_BUSY")?.insert(id, tx);
        let result = send(&json!({"kind":"adapter", "id":id, "config_id":self.config_id, "action":action, "value":value, "expected":expected}))
            .and_then(|_| rx.recv_timeout(Duration::from_secs(15)).map_err(|_| "SYNC_BRIDGE_UNAVAILABLE".into()));
        self.pending.lock().map_err(|_| "SYNC_BUSY")?.remove(&id);
        let response = result?;
        match response["error"].as_str() {
            Some("SYNC_LOCAL_CHANGED") => Err("SYNC_LOCAL_CHANGED".into()),
            Some(_) => Err("SYNC_CONFIG".into()),
            None => Ok(response["value"].clone()),
        }
    }
}
impl ConfigAdapter for ElectronAdapter {
    fn read(&self) -> Result<Value> {
        self.request("read", Value::Null, "")
    }
    fn apply(&self, value: Value, expected_sha256: &str) -> Result<()> {
        self.request("apply", value, expected_sha256).map(|_| ())
    }
}
fn main() {
    let Some(directory) = std::env::args_os().nth(1) else {
        return;
    };
    let pending: Pending = Arc::new(Mutex::new(HashMap::new()));
    let responses = pending.clone();
    let (commands, receiver) = mpsc::sync_channel::<Value>(16);
    std::thread::spawn(move || {
        let mut input = std::io::stdin().lock();
        loop {
            let mut line = String::new();
            if !matches!(
                (&mut input).take(1_048_577).read_line(&mut line),
                Ok(1..=1_048_576)
            ) || !line.ends_with('\n')
            {
                break;
            }
            let Ok(value) = serde_json::from_str::<Value>(&line) else {
                break;
            };
            if value["kind"] == "response" {
                if let Some(id) = value["id"].as_u64() {
                    if let Ok(mut pending) = responses.lock() {
                        if let Some(tx) = pending.remove(&id) {
                            let _ = tx.send(value);
                        }
                    }
                }
            } else if value["kind"] == "command" && commands.try_send(value).is_err() {
                break;
            }
        }
    });
    let sequence = Arc::new(AtomicU64::new(1));
    let start = |config_id: &'static str, label: &str, enabled_by_default| ai_config_sync::start(
        SyncOptions { app_id: "shixu-todo".into(), app_name: "TODO清单".into(),
            config_id: config_id.into(), label: label.into(), state_dir: directory.clone().into(), enabled_by_default },
        Arc::new(ElectronAdapter { pending: pending.clone(), sequence: sequence.clone(), config_id }),
    );
    let preferences = start("preferences", "桌面偏好", true);
    let ai = start("ai", "AI 服务配置（包含 API 密钥）", false);
    // Manager requests can call back through the independent stdin reader above.
    for request in receiver {
        let selected = match request["config_id"].as_str() {
            None | Some("preferences") => &preferences,
            Some("ai") => &ai,
            _ => { let _ = send(&json!({"kind":"result", "id":request["id"], "error":"SYNC_CONFIG"})); continue; }
        };
        let result = selected.as_ref().map_err(Clone::clone).and_then(|handle| {
            match request["action"].as_str() {
                Some("status") => handle.status(),
                Some("run") => handle.sync_now(),
                Some("enable") => request["enabled"]
                    .as_bool()
                    .ok_or_else(|| "SYNC_CONFIG".to_string())
                    .and_then(|v| handle.set_enabled(v)),
                Some("auto") => request["enabled"]
                    .as_bool()
                    .ok_or_else(|| "SYNC_CONFIG".to_string())
                    .and_then(|v| handle.set_auto_sync(v)),
                Some("changed") => handle.local_changed().map(|_| Value::Null),
                _ => Err("SYNC_CONFIG".into()),
            }
        });
        let response = match result {
            Ok(value) => json!({"kind":"result", "id":request["id"], "value":value}),
            Err(code) => json!({"kind":"result", "id":request["id"], "error":code}),
        };
        if send(&response).is_err() {
            break;
        }
    }
}
