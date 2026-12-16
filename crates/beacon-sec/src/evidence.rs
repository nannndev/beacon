//! Content-addressed evidence blob store for preserving HTTP request/response
//! receipts independently of transient traffic (ported from Go `evidence/store.go`).

use chrono::Utc;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use uuid::Uuid;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EvidenceReceipt {
    pub id: String,
    pub finding_id: String,
    pub method: String,
    pub url: String,
    #[serde(default)]
    pub request_headers: HashMap<String, String>,
    #[serde(default)]
    pub request_body_hash: Option<String>,
    pub status_code: u16,
    #[serde(default)]
    pub response_headers: HashMap<String, String>,
    #[serde(default)]
    pub response_body_hash: Option<String>,
    #[serde(default)]
    pub quote: String,
    pub captured_at: String,
}

#[derive(Clone)]
pub struct EvidenceStore {
    root: PathBuf,
}

impl EvidenceStore {
    pub fn new<P: AsRef<Path>>(data_dir: P) -> Self {
        Self {
            root: data_dir.as_ref().join("security_blobs"),
        }
    }

    fn blob_path(&self, hash: &str) -> Result<PathBuf, String> {
        if hash.len() != 64 || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err("Invalid SHA-256 evidence hash".into());
        }
        let lower = hash.to_lowercase();
        Ok(self.root.join(&lower[..2]).join(format!("{lower}.bin")))
    }

    pub fn write_blob(&self, bytes: &[u8]) -> Result<String, String> {
        let mut hasher = Sha256::new();
        hasher.update(bytes);
        let hash = hex::encode(hasher.finalize());
        let target = self.blob_path(&hash)?;
        if target.exists() {
            return Ok(hash);
        }
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("Failed to create blob dir: {e}"))?;
        }
        let staging = self.root.join(".staging");
        fs::create_dir_all(&staging).map_err(|e| format!("Failed to create staging dir: {e}"))?;
        let tmp = staging.join(format!("blob-{}.tmp", Uuid::new_v4()));
        fs::write(&tmp, bytes).map_err(|e| format!("Failed to write staged blob: {e}"))?;
        fs::rename(&tmp, &target).map_err(|e| format!("Failed to commit evidence blob: {e}"))?;
        Ok(hash)
    }

    pub fn read_blob(&self, hash: &str) -> Result<Vec<u8>, String> {
        let path = self.blob_path(hash)?;
        fs::read(&path).map_err(|e| format!("Evidence blob not found ({hash}): {e}"))
    }

    pub fn capture_receipt(
        &self,
        finding_id: &str,
        method: &str,
        url: &str,
        request_headers: HashMap<String, String>,
        request_body: &[u8],
        status_code: u16,
        response_headers: HashMap<String, String>,
        response_body: &[u8],
        quote: &str,
    ) -> Result<EvidenceReceipt, String> {
        let req_hash = if request_body.is_empty() {
            None
        } else {
            Some(self.write_blob(request_body)?)
        };
        let resp_hash = if response_body.is_empty() {
            None
        } else {
            Some(self.write_blob(response_body)?)
        };
        Ok(EvidenceReceipt {
            id: Uuid::new_v4().to_string(),
            finding_id: finding_id.to_string(),
            method: method.to_uppercase(),
            url: url.to_string(),
            request_headers,
            request_body_hash: req_hash,
            status_code,
            response_headers,
            response_body_hash: resp_hash,
            quote: quote.to_string(),
            captured_at: Utc::now().to_rfc3339(),
        })
    }
}
