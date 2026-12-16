//! Local Root CA & dynamic per-host leaf certificate generator for HTTPS MITM
//! interception (using `rcgen` 0.14 + `rustls` 0.23 ring provider).

use parking_lot::Mutex;
use rcgen::{BasicConstraints, CertificateParams, DnType, ExtendedKeyUsagePurpose, IsCa, Issuer, KeyPair, KeyUsagePurpose};
use rustls::crypto::ring::default_provider;
use rustls::pki_types::pem::PemObject;
use rustls::pki_types::{CertificateDer, PrivateKeyDer};
use rustls::ServerConfig;
use std::collections::HashMap;
use std::fs;
use std::path::Path;
use std::sync::Arc;

fn build_ca_params() -> Result<CertificateParams, String> {
    let mut params = CertificateParams::new(Vec::<String>::new())
        .map_err(|e| format!("CA params failed: {e}"))?;
    params
        .distinguished_name
        .push(DnType::CommonName, "Beacon Capture Proxy CA");
    params
        .distinguished_name
        .push(DnType::OrganizationName, "Beacon API Workbench");
    params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
    params.key_usages = vec![
        KeyUsagePurpose::KeyCertSign,
        KeyUsagePurpose::CrlSign,
        KeyUsagePurpose::DigitalSignature,
    ];
    Ok(params)
}

pub struct MitmCa {
    ca_cert_path: std::path::PathBuf,
    ca_cert_pem: String,
    ca_key_pem: String,
    ca_params: CertificateParams,
    ca_cert_der: CertificateDer<'static>,
    cache: Mutex<HashMap<String, Arc<ServerConfig>>>,
}

impl MitmCa {
    pub fn load_or_create<P: AsRef<Path>>(data_dir: P) -> Result<Self, String> {
        let dir = data_dir.as_ref();
        fs::create_dir_all(dir).map_err(|e| format!("Failed to create CA dir: {e}"))?;
        let cert_path = dir.join("proxy_ca_cert.pem");
        let key_path = dir.join("proxy_ca_key.pem");

        let ca_params = build_ca_params()?;
        let (ca_cert_pem, ca_key_pem) = if cert_path.exists() && key_path.exists() {
            let c = fs::read_to_string(&cert_path)
                .map_err(|e| format!("Failed to read proxy_ca_cert.pem: {e}"))?;
            let k = fs::read_to_string(&key_path)
                .map_err(|e| format!("Failed to read proxy_ca_key.pem: {e}"))?;
            (c, k)
        } else {
            let key = KeyPair::generate().map_err(|e| format!("CA keygen failed: {e}"))?;
            let cert = ca_params
                .self_signed(&key)
                .map_err(|e| format!("CA self-sign failed: {e}"))?;
            let cert_pem = cert.pem();
            let key_pem = key.serialize_pem();
            fs::write(&cert_path, &cert_pem)
                .map_err(|e| format!("Failed to write proxy_ca_cert.pem: {e}"))?;
            fs::write(&key_path, &key_pem)
                .map_err(|e| format!("Failed to write proxy_ca_key.pem: {e}"))?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let _ = fs::set_permissions(&key_path, fs::Permissions::from_mode(0o600));
            }
            (cert_pem, key_pem)
        };

        let ca_cert_der = CertificateDer::from_pem_slice(ca_cert_pem.as_bytes())
            .map_err(|e| format!("Invalid CA cert PEM: {e}"))?;

        Ok(Self {
            ca_cert_path: cert_path,
            ca_cert_pem,
            ca_key_pem,
            ca_params,
            ca_cert_der,
            cache: Mutex::new(HashMap::new()),
        })
    }

    pub fn ca_cert_path(&self) -> &Path {
        &self.ca_cert_path
    }

    pub fn ca_cert_pem(&self) -> &str {
        &self.ca_cert_pem
    }

    pub fn server_config_for_host(&self, host: &str) -> Result<Arc<ServerConfig>, String> {
        let clean_host = host.split(':').next().unwrap_or(host).trim().to_lowercase();
        if clean_host.is_empty() {
            return Err("Empty hostname for MITM leaf cert".into());
        }
        if let Some(cfg) = self.cache.lock().get(&clean_host) {
            return Ok(Arc::clone(cfg));
        }

        let ca_key = KeyPair::from_pem(&self.ca_key_pem)
            .map_err(|e| format!("Invalid CA key PEM: {e}"))?;
        let issuer = Issuer::from_params(&self.ca_params, &ca_key);

        let leaf_key = KeyPair::generate().map_err(|e| format!("Leaf keygen failed: {e}"))?;
        let mut params = CertificateParams::new(vec![clean_host.clone()])
            .map_err(|e| format!("Leaf params failed: {e}"))?;
        params.distinguished_name.push(DnType::CommonName, clean_host.clone());
        params.is_ca = IsCa::ExplicitNoCa;
        params.extended_key_usages = vec![ExtendedKeyUsagePurpose::ServerAuth];

        let leaf_cert = params
            .signed_by(&leaf_key, &issuer)
            .map_err(|e| format!("Leaf sign failed: {e}"))?;

        let leaf_der = CertificateDer::from_pem_slice(leaf_cert.pem().as_bytes())
            .map_err(|e| format!("Invalid leaf cert DER: {e}"))?;
        let key_der = PrivateKeyDer::from_pem_slice(leaf_key.serialize_pem().as_bytes())
            .map_err(|e| format!("Invalid leaf key DER: {e}"))?;

        let cfg = ServerConfig::builder_with_provider(Arc::new(default_provider()))
            .with_safe_default_protocol_versions()
            .map_err(|e| format!("TLS protocol config error: {e}"))?
            .with_no_client_auth()
            .with_single_cert(vec![leaf_der, self.ca_cert_der.clone()], key_der)
            .map_err(|e| format!("TLS ServerConfig error: {e}"))?;

        let arc_cfg = Arc::new(cfg);
        self.cache.lock().insert(clean_host, Arc::clone(&arc_cfg));
        Ok(arc_cfg)
    }
}
