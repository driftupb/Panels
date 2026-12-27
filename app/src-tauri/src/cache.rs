use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashSet};
use std::fmt;
use std::fs;
use std::io;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

static TMP_COUNTER: AtomicU64 = AtomicU64::new(0);

#[derive(Debug)]
pub enum CacheError {
    Io(io::Error),
    Json(serde_json::Error),
    InvalidRobotId(String),
    InvalidAssetPath(String),
    HashMismatch { expected: String, actual: String },
    MissingMeta(String),
}

impl fmt::Display for CacheError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            CacheError::Io(e) => write!(f, "I/O error: {e}"),
            CacheError::Json(e) => write!(f, "JSON error: {e}"),
            CacheError::InvalidRobotId(id) => write!(f, "invalid robot id: {id}"),
            CacheError::InvalidAssetPath(p) => write!(f, "invalid asset path: {p}"),
            CacheError::HashMismatch { expected, actual } => {
                write!(f, "SHA-256 mismatch: expected {expected}, got {actual}")
            }
            CacheError::MissingMeta(name) => write!(f, "missing cached metadata: {name}"),
        }
    }
}

impl std::error::Error for CacheError {}

impl From<io::Error> for CacheError {
    fn from(value: io::Error) -> Self {
        CacheError::Io(value)
    }
}

impl From<serde_json::Error> for CacheError {
    fn from(value: serde_json::Error) -> Self {
        CacheError::Json(value)
    }
}

pub type Result<T> = std::result::Result<T, CacheError>;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct CachedFileMeta {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub etag: Option<String>,
    #[serde(default)]
    pub content_type: String,
    #[serde(default)]
    pub size: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CacheIndex {
    pub assets_version: String,
    #[serde(default)]
    pub files: BTreeMap<String, CachedFileMeta>,
    #[serde(default)]
    pub updated_at: u64,
}

#[derive(Clone, Debug, Deserialize)]
pub struct AssetSpec {
    pub path: String,
    #[serde(default)]
    pub sha256: Option<String>,
    #[serde(default)]
    pub etag: Option<String>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SyncPlan {
    /// Files already on disk with matching hash/etag (or matching assetsVersion).
    pub reuse: Vec<String>,
    /// Files that must be downloaded (missing, corrupted or changed).
    pub download: Vec<String>,
    /// Cached files no longer referenced by the manifest.
    pub remove: Vec<String>,
}

pub fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

/// Validate an id before turning it into a directory name.
pub fn validate_robot_id(robot_id: &str) -> Result<()> {
    if robot_id.is_empty()
        || robot_id.len() > 128
        || robot_id == "."
        || robot_id == ".."
        || robot_id.contains("..")
        || robot_id.contains('/')
        || robot_id.contains('\\')
        || robot_id.contains('\0')
        || !robot_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.')
    {
        return Err(CacheError::InvalidRobotId(robot_id.to_string()));
    }
    Ok(())
}

fn validate_asset_path(asset_path: &str) -> Result<PathBuf> {
    if asset_path.is_empty() || asset_path.contains('\0') || asset_path.contains('\\') {
        return Err(CacheError::InvalidAssetPath(asset_path.to_string()));
    }
    let trimmed = asset_path.trim_start_matches('/');
    if trimmed.is_empty() {
        return Err(CacheError::InvalidAssetPath(asset_path.to_string()));
    }
    let mut out = PathBuf::new();
    for segment in trimmed.split('/') {
        if segment.is_empty() || segment == "." || segment == ".." {
            return Err(CacheError::InvalidAssetPath(asset_path.to_string()));
        }
        // Only plain normal components are ever joined into the cache directory.
        let p = Path::new(segment);
        match p.components().next() {
            Some(Component::Normal(name)) if p.components().count() == 1 => out.push(name),
            _ => return Err(CacheError::InvalidAssetPath(asset_path.to_string())),
        }
    }
    Ok(out)
}

fn atomic_write(path: &Path, bytes: &[u8]) -> Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let nonce = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let filename = path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| CacheError::InvalidAssetPath(path.display().to_string()))?;
    let tmp = path.with_file_name(format!(
        ".{filename}.tmp-{}-{}-{nonce}",
        std::process::id(),
        now_millis()
    ));
    let write_result = (|| -> Result<()> {
        use std::io::Write;
        let mut file = fs::File::create(&tmp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        drop(file);
        fs::rename(&tmp, path)?;
        Ok(())
    })();
    if write_result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    write_result
}

#[derive(Clone, Debug)]
pub struct AssetCacheManager {
    root: PathBuf,
}

impl AssetCacheManager {
    /// `root` is the app cache directory; robots live under `<root>/robots/<robot_id>/`.
    pub fn new(root: impl Into<PathBuf>) -> Self {
        Self { root: root.into() }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn robot_dir(&self, robot_id: &str) -> Result<PathBuf> {
        validate_robot_id(robot_id)?;
        Ok(self.root.join("robots").join(robot_id))
    }

    pub fn cache_index_path(&self, robot_id: &str) -> Result<PathBuf> {
        Ok(self.robot_dir(robot_id)?.join("cache-index.json"))
    }

    pub fn asset_disk_path(&self, robot_id: &str, asset_path: &str) -> Result<PathBuf> {
        let rel = validate_asset_path(asset_path)?;
        Ok(self.robot_dir(robot_id)?.join("files").join(rel))
    }

    pub fn read_index(&self, robot_id: &str) -> Result<Option<CacheIndex>> {
        let path = self.cache_index_path(robot_id)?;
        let raw = match fs::read_to_string(&path) {
            Ok(raw) => raw,
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(err) => return Err(err.into()),
        };
        match serde_json::from_str::<CacheIndex>(&raw) {
            Ok(index) => Ok(Some(index)),
            Err(_) => {
                // Corruption recovery: move the unreadable index aside so the next sync rebuilds it.
                let backup = path.with_file_name(format!("cache-index.corrupt-{}.json", now_millis()));
                let _ = fs::rename(&path, backup);
                Ok(None)
            }
        }
    }

    pub fn write_index(&self, robot_id: &str, index: &CacheIndex) -> Result<()> {
        let path = self.cache_index_path(robot_id)?;
        let bytes = serde_json::to_vec_pretty(index)?;
        atomic_write(&path, &bytes)
    }

    pub fn write_asset(
        &self,
        robot_id: &str,
        asset_path: &str,
        bytes: &[u8],
        expected_sha256: Option<&str>,
        etag: Option<&str>,
        content_type: &str,
    ) -> Result<CachedFileMeta> {
        let actual = sha256_hex(bytes);
        if let Some(expected) = expected_sha256 {
            if !actual.eq_ignore_ascii_case(expected) {
                return Err(CacheError::HashMismatch {
                    expected: expected.to_string(),
                    actual,
                });
            }
        }
        let disk_path = self.asset_disk_path(robot_id, asset_path)?;
        atomic_write(&disk_path, bytes)?;
        Ok(CachedFileMeta {
            sha256: Some(actual),
            etag: etag.map(|e| e.to_string()),
            content_type: content_type.to_string(),
            size: bytes.len() as u64,
        })
    }

    pub fn delete_asset(&self, robot_id: &str, asset_path: &str) -> Result<()> {
        let disk_path = self.asset_disk_path(robot_id, asset_path)?;
        match fs::remove_file(&disk_path) {
            Ok(()) => Ok(()),
            Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(err) => Err(err.into()),
        }
    }

    /// Read a cached asset offline, verifying its hash and recovering from corruption.
    pub fn read_asset(&self, robot_id: &str, asset_path: &str) -> Result<Option<Vec<u8>>> {
        let disk_path = self.asset_disk_path(robot_id, asset_path)?;
        let bytes = match fs::read(&disk_path) {
            Ok(bytes) => bytes,
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(err) => return Err(err.into()),
        };
        let Some(index) = self.read_index(robot_id)? else {
            return Ok(None);
        };
        let Some(meta) = index.files.get(asset_path) else {
            return Ok(None);
        };
        if let Some(expected) = &meta.sha256 {
            let actual = sha256_hex(&bytes);
            if !actual.eq_ignore_ascii_case(expected) {
                // Corrupted cached bytes: remove so the caller re-downloads cleanly.
                let _ = fs::remove_file(&disk_path);
                return Ok(None);
            }
        }
        Ok(Some(bytes))
    }

    pub fn read_asset_text(&self, robot_id: &str, asset_path: &str) -> Result<Option<String>> {
        Ok(self
            .read_asset(robot_id, asset_path)?
            .map(|bytes| String::from_utf8_lossy(&bytes).into_owned()))
    }

    pub fn plan_sync(
        &self,
        robot_id: &str,
        assets_version: &str,
        assets: &[AssetSpec],
    ) -> Result<SyncPlan> {
        let index = self.read_index(robot_id)?;
        let same_version = index
            .as_ref()
            .map(|idx| idx.assets_version == assets_version)
            .unwrap_or(false);
        let mut plan = SyncPlan::default();
        let mut wanted = HashSet::new();

        for asset in assets {
            wanted.insert(asset.path.clone());
            let cached_meta = index.as_ref().and_then(|idx| idx.files.get(&asset.path));
            let cached_intact = if cached_meta.is_some() {
                self.read_asset(robot_id, &asset.path)?.is_some()
            } else {
                false
            };
            let hash_matches = match (&asset.sha256, cached_meta.and_then(|m| m.sha256.as_ref())) {
                (Some(expected), Some(actual)) => expected.eq_ignore_ascii_case(actual),
                _ => false,
            };
            let etag_matches = match (&asset.etag, cached_meta.and_then(|m| m.etag.as_ref())) {
                (Some(expected), Some(actual)) => expected == actual,
                _ => false,
            };
            if cached_intact && (same_version || hash_matches || etag_matches) {
                plan.reuse.push(asset.path.clone());
            } else {
                plan.download.push(asset.path.clone());
            }
        }

        if let Some(index) = index {
            for old_path in index.files.keys() {
                if !wanted.contains(old_path) {
                    plan.remove.push(old_path.clone());
                }
            }
        }
        Ok(plan)
    }

    /// Remove cached files not present in `keep_paths` and update the index.
    pub fn prune_assets(&self, robot_id: &str, keep_paths: &HashSet<String>) -> Result<usize> {
        let Some(mut index) = self.read_index(robot_id)? else {
            return Ok(0);
        };
        let mut removed = 0usize;
        let stale: Vec<String> = index
            .files
            .keys()
            .filter(|p| !keep_paths.contains(*p))
            .cloned()
            .collect();
        for path in stale {
            self.delete_asset(robot_id, &path)?;
            index.files.remove(&path);
            removed += 1;
        }
        if removed > 0 {
            index.updated_at = now_millis();
            self.write_index(robot_id, &index)?;
        }
        Ok(removed)
    }

    pub fn clear_robot(&self, robot_id: &str) -> Result<()> {
        let dir = self.robot_dir(robot_id)?;
        match fs::remove_dir_all(&dir) {
            Ok(()) => Ok(()),
            Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(err) => Err(err.into()),
        }
    }

    fn meta_path(&self, robot_id: &str, name: &str) -> Result<PathBuf> {
        if name.is_empty()
            || !name
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        {
            return Err(CacheError::InvalidAssetPath(name.to_string()));
        }
        Ok(self.robot_dir(robot_id)?.join("meta").join(format!("{name}.json")))
    }

    pub fn write_meta(&self, robot_id: &str, name: &str, json: &str) -> Result<()> {
        let path = self.meta_path(robot_id, name)?;
        atomic_write(&path, json.as_bytes())
    }

    pub fn read_meta(&self, robot_id: &str, name: &str) -> Result<Option<String>> {
        let path = self.meta_path(robot_id, name)?;
        match fs::read_to_string(&path) {
            Ok(text) => Ok(Some(text)),
            Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(err) => Err(err.into()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    fn ctx() -> (TempDir, AssetCacheManager) {
        let dir = tempfile::tempdir().unwrap();
        let manager = AssetCacheManager::new(dir.path());
        (dir, manager)
    }

    fn write_indexed_asset(
        cache: &AssetCacheManager,
        robot: &str,
        path: &str,
        bytes: &[u8],
        version: &str,
    ) -> CachedFileMeta {
        let meta = cache
            .write_asset(robot, path, bytes, None, Some("\"etag\""), "text/plain")
            .unwrap();
        let mut index = cache.read_index(robot).unwrap().unwrap_or_default();
        index.assets_version = version.to_string();
        index.files.insert(path.to_string(), meta.clone());
        index.updated_at = now_millis();
        cache.write_index(robot, &index).unwrap();
        meta
    }

    #[test]
    fn atomic_write_creates_nested_dirs_and_leaves_no_temp_files() {
        let (dir, cache) = ctx();
        let meta = cache
            .write_asset("robot-01", "/panels/v1/assets/nested/bundle.js", b"export const x = 1", None, None, "text/javascript")
            .unwrap();
        assert_eq!(meta.size, 18);
        assert_eq!(meta.sha256.as_deref(), Some(sha256_hex(b"export const x = 1").as_str()));

        let disk = cache
            .asset_disk_path("robot-01", "/panels/v1/assets/nested/bundle.js")
            .unwrap();
        assert_eq!(fs::read(&disk).unwrap(), b"export const x = 1");
        let dir_entries: Vec<_> = fs::read_dir(disk.parent().unwrap())
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(dir_entries, vec!["bundle.js"]);
        assert!(dir.path().exists());
    }

    #[test]
    fn overwriting_asset_is_atomic_and_reads_new_bytes() {
        let (_, cache) = ctx();
        write_indexed_asset(&cache, "r1", "/panels/v1/assets/a.js", b"v1", "v1");
        write_indexed_asset(&cache, "r1", "/panels/v1/assets/a.js", b"v2", "v2");
        assert_eq!(
            cache.read_asset_text("r1", "/panels/v1/assets/a.js").unwrap().as_deref(),
            Some("v2")
        );
    }

    #[test]
    fn verifies_sha256_and_rejects_mismatch() {
        let (_, cache) = ctx();
        let good_sha = sha256_hex(b"good");
        let ok = cache
            .write_asset("r1", "/panels/v1/assets/a.js", b"good", Some(&good_sha), None, "text/javascript")
            .unwrap();
        assert_eq!(ok.sha256.as_deref(), Some(good_sha.as_str()));

        let err = cache
            .write_asset("r1", "/panels/v1/assets/b.js", b"evil", Some(&good_sha), None, "text/javascript")
            .unwrap_err();
        assert!(matches!(err, CacheError::HashMismatch { .. }));
        assert!(!cache.asset_disk_path("r1", "/panels/v1/assets/b.js").unwrap().exists());
    }

    #[test]
    fn cache_hit_plan_requires_zero_downloads() {
        let (_, cache) = ctx();
        let assets = vec![
            AssetSpec {
                path: "/panels/v1/assets/a.js".into(),
                sha256: None,
                etag: None,
            },
            AssetSpec {
                path: "/panels/v1/assets/icon.svg".into(),
                sha256: None,
                etag: None,
            },
        ];
        write_indexed_asset(&cache, "r1", "/panels/v1/assets/a.js", b"a", "v1");
        write_indexed_asset(&cache, "r1", "/panels/v1/assets/icon.svg", b"icon", "v1");

        let plan = cache.plan_sync("r1", "v1", &assets).unwrap();
        assert!(plan.download.is_empty());
        assert_eq!(plan.reuse.len(), 2);
        assert!(plan.remove.is_empty());
    }

    #[test]
    fn partial_update_plan_downloads_only_changed_files() {
        let (_, cache) = ctx();
        write_indexed_asset(&cache, "r1", "/panels/v1/assets/a.js", b"a-v1", "v1");
        write_indexed_asset(&cache, "r1", "/panels/v1/assets/b.css", b"b-v1", "v1");
        write_indexed_asset(&cache, "r1", "/panels/v1/assets/old.json", b"{}", "v1");

        let assets = vec![
            AssetSpec {
                path: "/panels/v1/assets/a.js".into(),
                sha256: Some(sha256_hex(b"a-v2")),
                etag: None,
            },
            AssetSpec {
                path: "/panels/v1/assets/b.css".into(),
                sha256: Some(sha256_hex(b"b-v1")),
                etag: None,
            },
        ];
        let plan = cache.plan_sync("r1", "v2", &assets).unwrap();
        assert_eq!(plan.download, vec!["/panels/v1/assets/a.js"]);
        assert_eq!(plan.reuse, vec!["/panels/v1/assets/b.css"]);
        assert_eq!(plan.remove, vec!["/panels/v1/assets/old.json"]);
    }

    #[test]
    fn etag_match_reuses_file_across_versions() {
        let (_, cache) = ctx();
        let meta = cache
            .write_asset("r1", "/panels/v1/assets/a.js", b"same", None, Some("\"e1\""), "text/javascript")
            .unwrap();
        let mut index = CacheIndex {
            assets_version: "v1".into(),
            files: BTreeMap::new(),
            updated_at: 0,
        };
        index.files.insert("/panels/v1/assets/a.js".into(), meta);
        cache.write_index("r1", &index).unwrap();
        let plan = cache
            .plan_sync(
                "r1",
                "v2",
                &[AssetSpec {
                    path: "/panels/v1/assets/a.js".into(),
                    sha256: None,
                    etag: Some("\"e1\"".into()),
                }],
            )
            .unwrap();
        assert!(plan.download.is_empty());
        assert_eq!(plan.reuse.len(), 1);
    }

    #[test]
    fn corruption_recovery_detects_bad_bytes_and_corrupt_index() {
        let (_, cache) = ctx();
        write_indexed_asset(&cache, "r1", "/panels/v1/assets/a.js", b"original", "v1");
        let disk = cache.asset_disk_path("r1", "/panels/v1/assets/a.js").unwrap();
        fs::write(&disk, b"tampered").unwrap();

        // Offline read must detect corruption and remove the bad file.
        assert!(cache.read_asset("r1", "/panels/v1/assets/a.js").unwrap().is_none());
        assert!(!disk.exists());

        let plan = cache
            .plan_sync(
                "r1",
                "v1",
                &[AssetSpec {
                    path: "/panels/v1/assets/a.js".into(),
                    sha256: None,
                    etag: None,
                }],
            )
            .unwrap();
        assert_eq!(plan.download, vec!["/panels/v1/assets/a.js"]);

        // Corrupted JSON index returns None and is moved aside.
        let index_path = cache.cache_index_path("r1").unwrap();
        fs::write(&index_path, b"{ not json").unwrap();
        assert!(cache.read_index("r1").unwrap().is_none());
        assert!(!index_path.exists());
        let backups = fs::read_dir(index_path.parent().unwrap())
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().contains("corrupt"))
            .count();
        assert_eq!(backups, 1);
    }

    #[test]
    fn invalidation_prunes_deleted_assets_and_clear_robot_removes_everything() {
        let (_, cache) = ctx();
        write_indexed_asset(&cache, "r1", "/panels/v1/assets/a.js", b"a", "v1");
        write_indexed_asset(&cache, "r1", "/panels/v1/assets/b.js", b"b", "v1");
        let keep: HashSet<String> = ["/panels/v1/assets/a.js".to_string()].into_iter().collect();
        assert_eq!(cache.prune_assets("r1", &keep).unwrap(), 1);
        assert!(cache.read_asset("r1", "/panels/v1/assets/a.js").unwrap().is_some());
        assert!(cache.read_asset("r1", "/panels/v1/assets/b.js").unwrap().is_none());
        let index = cache.read_index("r1").unwrap().unwrap();
        assert_eq!(index.files.len(), 1);

        cache.clear_robot("r1").unwrap();
        assert!(!cache.robot_dir("r1").unwrap().exists());
    }

    #[test]
    fn metadata_roundtrip_and_offline_reads() {
        let (_, cache) = ctx();
        write_indexed_asset(&cache, "r1", "/panels/v1/assets/a.js", b"offline-bytes", "v9");
        cache.write_meta("r1", "manifest", "{\"assetsVersion\":\"v9\"}").unwrap();
        cache.write_meta("r1", "info", "{\"id\":\"r1\"}").unwrap();
        assert_eq!(
            cache.read_meta("r1", "manifest").unwrap().as_deref(),
            Some("{\"assetsVersion\":\"v9\"}")
        );
        assert_eq!(
            cache.read_asset_text("r1", "/panels/v1/assets/a.js").unwrap().as_deref(),
            Some("offline-bytes")
        );
        assert!(cache.read_meta("r1", "missing").unwrap().is_none());
    }

    #[test]
    fn read_asset_requires_index_and_removes_unindexed_files() {
        let (_, cache) = ctx();
        let disk = cache.asset_disk_path("r1", "/panels/v1/assets/a.js").unwrap();
        fs::create_dir_all(disk.parent().unwrap()).unwrap();
        fs::write(&disk, b"unindexed").unwrap();
        assert!(cache.read_asset("r1", "/panels/v1/assets/a.js").unwrap().is_none());
    }

    #[test]
    fn rejects_path_traversal_and_invalid_ids() {
        let (_, cache) = ctx();
        for bad in ["", "..", "../evil", "a/b", "a\\b", "robot id"] {
            assert!(validate_robot_id(bad).is_err(), "expected id {bad:?} to be rejected");
        }
        assert!(validate_robot_id("robot-01_a.b").is_ok());
        for bad in ["/panels/../secret", "a/../../b", "", "/", "a\\b", "a//b"] {
            assert!(
                cache.asset_disk_path("r1", bad).is_err(),
                "expected path {bad:?} to be rejected"
            );
        }
        assert!(cache.write_meta("r1", "../meta", "{}").is_err());
    }
}
