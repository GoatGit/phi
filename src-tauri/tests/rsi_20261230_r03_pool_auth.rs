use phi_lib::Database;
use serde_json::json;

#[test]
fn count_only_switch_does_not_leave_phantom_held_balance() {
    let db = Database::memory().expect("mem db");
    let count_only_policy = serde_json::from_value(json!({
        "countOnly": true,
        "revision": 0,
        "enabled": true,
        "limit": "10",
        "reserve": "0",
        "estimate": "4",
        "rules": [],
        "model": "",
        "peakStart": 0,
        "peakEnd": 14,
        "factor": "1",
        "hours": 24,
        "anchor": 0,
        "requests": 10,
        "protected": 0
    }))
    .expect("policy json");
    let saved = db.pool(Some(count_only_policy)).expect("save count_only");
    let rev = serde_json::to_value(&saved).unwrap()["policy"]["revision"]
        .as_u64()
        .expect("revision");

    for i in 0..3 {
        let req_id = format!("req-count-only-{i}");
        let rec = serde_json::from_value(json!({
            "id": req_id,
            "createdAt": 1_700_000_000_000i64,
            "bindingId": "local:codex",
            "agent": "codex",
            "tool": "codex",
            "projectId": null,
            "sessionId": null,
            "requestModel": "gpt-5.5",
            "state": "pending",
            "reasonCodes": [],
            "estimatedCostUsd": "0",
            "tokens": 0,
            "unknownCostAttempts": 0,
            "unknownUsageAttempts": 0,
            "attempts": 0
        }))
        .expect("record json");
        db.ledger_start(&rec).expect("start");
        let adm = db
            .ledger_admit(&req_id, "codex:p1", None, "gpt-5.5", None)
            .expect("admit");
        assert!(adm.blocked.is_none());
        db.ledger_settle(&req_id, 1, "completed", None, None, true)
            .expect("settle");
    }

    let cost_policy = serde_json::from_value(json!({
        "countOnly": false,
        "revision": rev,
        "enabled": true,
        "limit": "10",
        "reserve": "0",
        "estimate": "2",
        "rules": [],
        "model": "",
        "peakStart": 0,
        "peakEnd": 14,
        "factor": "1",
        "hours": 24,
        "anchor": 0,
        "requests": 0,
        "protected": 0
    }))
    .expect("cost policy json");
    let snap = db.pool(Some(cost_policy)).expect("switch to cost mode");
    let snap_val = serde_json::to_value(&snap).unwrap();
    assert_eq!(
        snap_val["held"].as_str(),
        Some("0"),
        "completed count_only calls must not leave phantom held balance, got {:?}",
        snap_val["held"]
    );
    assert_eq!(snap_val["available"].as_str(), Some("10"));
}

#[test]
fn pre_upstream_failed_attempt_without_usage_releases_hold_while_interrupted_stays_held() {
    let db = Database::memory().expect("mem db");
    let policy = serde_json::from_value(json!({
        "countOnly": false,
        "revision": 0,
        "enabled": true,
        "limit": "10",
        "reserve": "0",
        "estimate": "5",
        "rules": [],
        "model": "",
        "peakStart": 0,
        "peakEnd": 14,
        "factor": "1",
        "hours": 24,
        "anchor": 0,
        "requests": 0,
        "protected": 0
    }))
    .expect("policy");
    db.pool(Some(policy)).expect("save policy");
    let price = serde_json::from_value(json!({
        "input": "1",
        "output": "1",
        "cacheRead": "0",
        "cacheCreation": "0",
        "multiplier": "1"
    }))
    .expect("price");

    let make_rec = |id: &str| {
        serde_json::from_value(json!({
            "id": id,
            "createdAt": 1_700_000_000_000i64,
            "bindingId": "local:codex",
            "agent": "codex",
            "tool": "codex",
            "projectId": null,
            "sessionId": null,
            "requestModel": "gpt-5.5",
            "state": "pending",
            "reasonCodes": [],
            "estimatedCostUsd": "0",
            "tokens": 0,
            "unknownCostAttempts": 0,
            "unknownUsageAttempts": 0,
            "attempts": 0
        }))
        .expect("rec")
    };

    db.ledger_start(&make_rec("fail-pre")).expect("start fail");
    db.ledger_admit(
        "fail-pre",
        "codex:p1",
        None,
        "gpt-5.5",
        Some(serde_json::from_value(serde_json::to_value(&price).unwrap()).unwrap()),
    )
    .expect("admit fail");
    db.ledger_settle("fail-pre", 1, "failed", Some("connect".into()), None, false)
        .expect("settle fail");
    let snap_after_fail = serde_json::to_value(db.pool(None).expect("pool")).unwrap();
    assert_eq!(
        snap_after_fail["held"].as_str(),
        Some("0"),
        "uncommitted failed attempt without usage must release hold, got {:?}",
        snap_after_fail["held"]
    );

    db.ledger_start(&make_rec("int-1")).expect("start int");
    db.ledger_admit("int-1", "codex:p1", None, "gpt-5.5", Some(price))
        .expect("admit int");
    db.ledger_settle("int-1", 1, "interrupted", None, None, true)
        .expect("settle int");
    let snap_after_int = serde_json::to_value(db.pool(None).expect("pool")).unwrap();
    assert_eq!(
        snap_after_int["held"].as_str(),
        Some("5"),
        "interrupted attempt must remain held"
    );
}
