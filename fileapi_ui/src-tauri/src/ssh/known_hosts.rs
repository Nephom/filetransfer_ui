// Trust a new host on first use. A replacement requires a matching approval
// on a fresh handshake unless the user explicitly disabled confirmations.
use russh::keys::{
    known_hosts::{known_host_keys_path, learn_known_hosts_path},
    HashAlg, PublicKey,
};
use std::{
    fs,
    io::Write,
    path::Path,
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
};

static CONFIRM: AtomicBool = AtomicBool::new(true);
static FILE_LOCK: Mutex<()> = Mutex::new(());

pub fn set_confirmation(enabled: bool) {
    CONFIRM.store(enabled, Ordering::SeqCst);
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Change {
    host: String,
    port: u16,
    old_fingerprints: Vec<String>,
    new_fingerprint: String,
}

pub fn verify_and_learn(
    host: &str,
    port: u16,
    key: &PublicKey,
    approval: Option<&Change>,
) -> Result<Option<Change>, String> {
    let path = crate::ssh_storage_dir()?.join("known_hosts");
    let _guard = FILE_LOCK.lock().map_err(|e| e.to_string())?;
    verify(
        &path,
        host,
        port,
        key,
        approval,
        CONFIRM.load(Ordering::SeqCst),
    )
    .map_err(|e| e.to_string())
}

fn verify(
    path: &Path,
    host: &str,
    port: u16,
    key: &PublicKey,
    approval: Option<&Change>,
    confirm: bool,
) -> Result<Option<Change>, Box<dyn std::error::Error>> {
    if host.is_empty() || host.contains([',', '|', '#']) || host.chars().any(char::is_whitespace) {
        return Err("Invalid SSH hostname".into());
    }
    let before = match fs::read(path) {
        Ok(data) => data,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Vec::new(),
        Err(e) => return Err(e.into()),
    };
    let recorded = known_host_keys_path(host, port, path)?;
    if recorded.iter().any(|(_, k)| k == key) {
        return Ok(None);
    }
    if recorded.is_empty() {
        if approval.is_some_and(|a| a.host == host && a.port == port) {
            return Err("SSH host record disappeared during confirmation".into());
        }
        learn_known_hosts_path(host, port, key, path)?;
        return Ok(None);
    }
    let change = Change {
        host: host.to_owned(),
        port,
        old_fingerprints: recorded
            .iter()
            .map(|(_, k)| k.fingerprint(HashAlg::Sha256).to_string())
            .collect(),
        new_fingerprint: key.fingerprint(HashAlg::Sha256).to_string(),
    };
    if confirm && approval != Some(&change) {
        return Ok(Some(change));
    }

    // Preserve comments and unrelated hosts, including aliases sharing a line.
    // Refuse ambiguous or hashed entries instead of rewriting another host.
    let label = if port == 22 {
        host.to_owned()
    } else {
        format!("[{host}]:{port}")
    };
    let mut output =
        tempfile::NamedTempFile::new_in(path.parent().ok_or("Missing known_hosts parent")?)?;
    let mut replaced = 0;
    for line in std::str::from_utf8(&before)?.split_inclusive('\n') {
        if let Some((names, detail)) = line.split_once(' ') {
            if names.split(',').any(|name| name == label) {
                let parsed = PublicKey::from_openssh(detail.trim_end())?;
                if !recorded.iter().any(|(_, old)| *old == parsed) {
                    return Err("Unexpected SSH host record".into());
                }
                replaced += 1;
                let remaining = names
                    .split(',')
                    .filter(|name| *name != label)
                    .collect::<Vec<_>>();
                if !remaining.is_empty() {
                    write!(output, "{} {}", remaining.join(","), detail)?;
                }
                continue;
            }
        }
        output.write_all(line.as_bytes())?;
    }
    if replaced != recorded.len() || fs::symlink_metadata(path)?.file_type().is_symlink() {
        return Err("Review the SSH known_hosts entry manually before reconnecting".into());
    }
    writeln!(output, "\n{label} {}", key.to_openssh()?)?;
    output.as_file().sync_all()?;
    if fs::read(path)? != before {
        return Err("SSH known_hosts changed during confirmation".into());
    }
    output.persist(path)?;
    crate::oplog::log(
        "WARN",
        "ssh_host_key",
        if confirm {
            "user_confirmed"
        } else {
            "automatic_replacement"
        },
        &label,
        "terminal",
        &format!(
            "{} -> {}",
            change.old_fingerprints.join(", "),
            change.new_fingerprint
        ),
    );
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn change_requires_matching_fingerprints_and_preserves_other_hosts() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("known_hosts");
        let old = PublicKey::from_openssh(
            "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJdD7y3aLq454yWBdwLWbieU1ebz9/cu7/QEXn9OIeZJ",
        )
        .unwrap();
        let new = PublicKey::from_openssh(
            "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIA6rWI3G2sz07DnfFlrouTcysQlj2P+jpNSOEWD9OJ3X",
        )
        .unwrap();
        let original = format!("# keep\nlab,alias {}\n", old.to_openssh().unwrap());
        fs::write(&path, &original).unwrap();
        let change = verify(&path, "lab", 22, &new, None, true).unwrap().unwrap();
        let mut stale = change.clone();
        stale.new_fingerprint.clear();
        assert!(verify(&path, "lab", 22, &new, Some(&stale), true)
            .unwrap()
            .is_some());
        assert_eq!(fs::read_to_string(&path).unwrap(), original);
        assert!(verify(&path, "lab", 22, &new, Some(&change), true)
            .unwrap()
            .is_none());
        assert!(verify(&path, "lab", 22, &new, None, true)
            .unwrap()
            .is_none());
        assert!(verify(&path, "alias", 22, &old, None, true)
            .unwrap()
            .is_none());
        assert!(verify(&path, "lab", 22, &old, None, false)
            .unwrap()
            .is_none());
        assert!(verify(&path, "lab", 22, &old, None, true)
            .unwrap()
            .is_none());
    }
}
