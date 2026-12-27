use serde::{Deserialize, Serialize};
use std::fmt;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

static TMP_COUNTER: AtomicU64 = AtomicU64::new(0);

#[derive(Debug)]
pub enum ProfileError {
    Io(io::Error),
    Json(serde_json::Error),
}

impl fmt::Display for ProfileError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ProfileError::Io(e) => write!(f, "I/O error: {e}"),
            ProfileError::Json(e) => write!(f, "JSON error: {e}"),
        }
    }
}

impl std::error::Error for ProfileError {}
impl From<io::Error> for ProfileError {
    fn from(v: io::Error) -> Self {
        ProfileError::Io(v)
    }
}
impl From<serde_json::Error> for ProfileError {
    fn from(v: serde_json::Error) -> Self {
        ProfileError::Json(v)
    }
}

pub type Result<T> = std::result::Result<T, ProfileError>;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, Default)]
pub struct AuthCredentials {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub password: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct SavedRobotProfile {
    pub id: String,
    #[serde(default)]
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    #[serde(default)]
    pub last_address: String,
    #[serde(default)]
    pub transport: String,
    #[serde(default)]
    pub auth_mode: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credentials: Option<AuthCredentials>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_connected_at: Option<u64>,
    #[serde(default)]
    pub cached: bool,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

fn atomic_write(path: &Path, bytes: &[u8]) -> Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let nonce = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("profiles");
    let tmp = path.with_file_name(format!(
        ".{name}.tmp-{}-{}-{nonce}",
        std::process::id(),
        now_ms()
    ));
    let result = (|| -> Result<()> {
        use std::io::Write;
        let mut options = fs::OpenOptions::new();
        options.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&tmp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&tmp, path)?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result
}

/// Saved robot profile + credential storage persisted as one atomic JSON file.
#[derive(Clone, Debug)]
pub struct ProfileStore {
    path: PathBuf,
}

impl ProfileStore {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self { path: path.into() }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn load(&self) -> Result<Vec<SavedRobotProfile>> {
        let raw = match fs::read_to_string(&self.path) {
            Ok(raw) => raw,
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(err) => return Err(err.into()),
        };
        match serde_json::from_str::<Vec<SavedRobotProfile>>(&raw) {
            Ok(profiles) => Ok(profiles),
            Err(_) => {
                // Keep a backup of the corrupt file rather than silently overwriting user data.
                let backup = self.path.with_file_name(format!("profiles.corrupt-{}.json", now_ms()));
                let _ = fs::rename(&self.path, backup);
                Ok(Vec::new())
            }
        }
    }

    pub fn save(&self, profiles: &[SavedRobotProfile]) -> Result<()> {
        let bytes = serde_json::to_vec_pretty(profiles)?;
        atomic_write(&self.path, &bytes)
    }

    pub fn upsert(&self, profile: SavedRobotProfile) -> Result<Vec<SavedRobotProfile>> {
        let mut profiles = self.load()?;
        if let Some(existing) = profiles.iter_mut().find(|p| p.id == profile.id) {
            *existing = profile;
        } else {
            profiles.push(profile);
        }
        self.save(&profiles)?;
        Ok(profiles)
    }

    pub fn remove(&self, id: &str) -> Result<Vec<SavedRobotProfile>> {
        let mut profiles = self.load()?;
        profiles.retain(|p| p.id != id);
        self.save(&profiles)?;
        Ok(profiles)
    }

    pub fn get(&self, id: &str) -> Result<Option<SavedRobotProfile>> {
        Ok(self.load()?.into_iter().find(|p| p.id == id))
    }

    pub fn update_credentials(&self, id: &str, credentials: AuthCredentials) -> Result<Option<SavedRobotProfile>> {
        let mut profiles = self.load()?;
        let mut updated = None;
        for profile in profiles.iter_mut() {
            if profile.id == id {
                profile.credentials = Some(credentials.clone());
                updated = Some(profile.clone());
                break;
            }
        }
        if updated.is_some() {
            self.save(&profiles)?;
        }
        Ok(updated)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn sample(id: &str) -> SavedRobotProfile {
        SavedRobotProfile {
            id: id.into(),
            name: format!("Robot {id}"),
            icon: Some("data:image/svg+xml;base64,AAA".into()),
            last_address: "http://192.168.1.50:8080".into(),
            transport: "http".into(),
            auth_mode: "account".into(),
            credentials: Some(AuthCredentials {
                key: None,
                token: Some("jwt-token".into()),
                username: Some("admin".into()),
                password: None,
            }),
            description: Some("Test robot".into()),
            last_connected_at: Some(1234),
            cached: true,
        }
    }

    #[test]
    fn persists_profiles_and_credentials_across_reloads() {
        let dir = TempDir::new().unwrap();
        let store = ProfileStore::new(dir.path().join("profiles.json"));
        assert!(store.load().unwrap().is_empty());
        let saved = store.upsert(sample("robot-01")).unwrap();
        assert_eq!(saved.len(), 1);
        assert!(store.path().exists());

        // Fresh instance simulates app restart.
        let reloaded = ProfileStore::new(store.path().to_path_buf());
        let list = reloaded.load().unwrap();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, "robot-01");
        assert_eq!(list[0].last_address, "http://192.168.1.50:8080");
        assert_eq!(list[0].credentials.as_ref().unwrap().token.as_deref(), Some("jwt-token"));
        assert_eq!(list[0].icon.as_deref(), Some("data:image/svg+xml;base64,AAA"));

        let found = reloaded.get("robot-01").unwrap().unwrap();
        assert_eq!(found.name, "Robot robot-01");
    }

    #[test]
    fn upsert_updates_existing_and_remove_deletes() {
        let dir = TempDir::new().unwrap();
        let store = ProfileStore::new(dir.path().join("profiles.json"));
        store.upsert(sample("robot-01")).unwrap();
        store.upsert(sample("robot-02")).unwrap();
        let mut updated = sample("robot-01");
        updated.name = "Renamed".into();
        updated.credentials = Some(AuthCredentials { key: Some("k".into()), ..Default::default() });
        let list = store.upsert(updated).unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(list.iter().find(|p| p.id == "robot-01").unwrap().name, "Renamed");
        assert_eq!(
            list.iter().find(|p| p.id == "robot-01").unwrap().credentials.as_ref().unwrap().key.as_deref(),
            Some("k")
        );

        let after = store.remove("robot-01").unwrap();
        assert_eq!(after.len(), 1);
        assert_eq!(after[0].id, "robot-02");
        assert!(store.get("robot-01").unwrap().is_none());
    }

    #[test]
    fn updates_credentials_per_robot_only() {
        let dir = TempDir::new().unwrap();
        let store = ProfileStore::new(dir.path().join("profiles.json"));
        store.upsert(sample("a")).unwrap();
        store.upsert(sample("b")).unwrap();
        let updated = store
            .update_credentials("a", AuthCredentials { token: Some("new-token".into()), ..Default::default() })
            .unwrap()
            .unwrap();
        assert_eq!(updated.credentials.unwrap().token.as_deref(), Some("new-token"));
        assert!(store.update_credentials("missing", AuthCredentials::default()).unwrap().is_none());
        let list = store.load().unwrap();
        assert_eq!(list.iter().find(|p| p.id == "b").unwrap().credentials.as_ref().unwrap().token.as_deref(), Some("jwt-token"));
    }

    #[test]
    fn recovers_from_corrupt_profile_file_without_losing_backup() {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("profiles.json");
        fs::write(&path, b"{ definitely not json").unwrap();
        let store = ProfileStore::new(&path);
        assert!(store.load().unwrap().is_empty());
        assert!(!path.exists());
        let backups: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().contains("profiles.corrupt"))
            .collect();
        assert_eq!(backups.len(), 1);
        // Store is usable again after recovery.
        store.upsert(sample("fresh")).unwrap();
        assert_eq!(store.load().unwrap().len(), 1);
    }

    #[cfg(unix)]
    #[test]
    fn profile_file_is_not_world_readable() {
        use std::os::unix::fs::PermissionsExt;
        let dir = TempDir::new().unwrap();
        let store = ProfileStore::new(dir.path().join("profiles.json"));
        store.upsert(sample("secret-robot")).unwrap();
        let mode = fs::metadata(store.path()).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
    }

    #[test]
    fn writes_atomically_without_leaving_temp_files() {
        let dir = TempDir::new().unwrap();
        let store = ProfileStore::new(dir.path().join("profiles.json"));
        for i in 0..5 {
            let mut p = sample("robot-01");
            p.last_connected_at = Some(i);
            store.upsert(p).unwrap();
        }
        let names: Vec<String> = fs::read_dir(dir.path())
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(names, vec!["profiles.json"]);
    }
}
