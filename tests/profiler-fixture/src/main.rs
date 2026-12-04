use anyhow::Result;
use rusqlite::{Connection, OpenFlags};
use std::{path::Path, sync::Mutex};

struct Store {
    conn: Mutex<Connection>,
}
impl Store {
    fn with<T>(&self, f: impl FnOnce(&Connection) -> Result<T>) -> Result<T> {
        let connection = self
            .conn
            .lock()
            .map_err(|_| anyhow::anyhow!("database lock poisoned"))?;
        f(&connection)
    }
}
#[path = "../../../crates/oxroute-core/src/store/profiler.rs"]
mod profiler;

fn main() -> Result<()> {
    let arguments: Vec<String> = std::env::args().collect();
    anyhow::ensure!(
        arguments.len() == 3,
        "expected database and private output paths"
    );
    let store = Store {
        conn: Mutex::new(Connection::open_with_flags(
            Path::new(&arguments[1]),
            OpenFlags::SQLITE_OPEN_READ_ONLY,
        )?),
    };
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)?
        .as_secs_f64();
    let result = store.development_profile(now - 86400., now)?;
    std::fs::write(&arguments[2], serde_json::to_vec(&result)?)?;
    println!(
        "{}",
        serde_json::json!({"requests":result["requests"].as_array().map(Vec::len),"omitted":result["omitted"]})
    );
    Ok(())
}
