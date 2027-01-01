use phi_mesh_core::protocol::{NodePermissions, TrustedNode};
use phi_mesh_core::store::{JsonFileTrustStore, TrustStore};
use std::fs;

fn sample_node(id: &str) -> TrustedNode {
    TrustedNode {
        node_id: id.into(),
        display_name: "Test PC".into(),
        platform: "macos".into(),
        paired_at_ms: 1000,
        permissions: NodePermissions::default(),
        last_seen_ms: None,
        last_rtt_ms: None,
        last_path: None,
    }
}

#[test]
fn corrupted_trust_store_refuses_overwrite_on_upsert() {
    let dir = tempfile::tempdir().expect("tempdir");
    let path = dir.path().join("trusted_nodes.json");
    let corrupt = "{not-valid-json";
    fs::write(&path, corrupt).expect("seed corrupt file");

    let store = JsonFileTrustStore::new(&path);
    let err = store.upsert(sample_node("node-a")).unwrap_err();
    assert!(!err.is_empty(), "upsert must fail instead of wiping corrupt store");
    assert_eq!(
        fs::read_to_string(&path).expect("read back"),
        corrupt,
        "corrupt file must be preserved for recovery"
    );
}

#[test]
fn corrupted_trust_store_refuses_overwrite_on_rename_and_revoke() {
    let dir = tempfile::tempdir().expect("tempdir");
    let path = dir.path().join("trusted_nodes.json");
    let corrupt = "[{\"node_id\":";
    fs::write(&path, corrupt).expect("seed corrupt file");

    let store = JsonFileTrustStore::new(&path);
    assert!(store.rename("node-a", "New Name").is_err());
    assert!(store.revoke("node-a").is_err());
    assert_eq!(fs::read_to_string(&path).expect("read back"), corrupt);
}
