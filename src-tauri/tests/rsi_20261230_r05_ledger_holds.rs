use phi_lib::Database;
use serde_json::json;

#[test]
fn ambiguous_failures_stay_held_while_unbilled_failures_release_hold() {
    let db = Database::memory().expect("mem db");
    let policy = serde_json::from_value(json!({
        "countOnly": false,
        "revision": 0,
        "enabled": true,
        "limit": "100",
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
    let make_price = || {
        serde_json::from_value(json!({
            "input": "1",
            "output": "1",
            "cacheRead": "0",
            "cacheCreation": "0",
            "multiplier": "1"
        }))
        .expect("price")
    };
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

    // Unbilled failure reasons must release the $5 hold immediately.
    for reason in [
        "connect",
        "authentication",
        "rate_limit",
        "request_rejected",
        "circuit_open",
        "configuration",
    ] {
        let id = format!("unbilled-{reason}");
        db.ledger_start(&make_rec(&id)).expect("start");
        db.ledger_admit(&id, "codex:p1", None, "gpt-5.5", Some(make_price()))
            .expect("admit");
        db.ledger_settle(&id, 1, "failed", Some(reason), None, false)
            .expect("settle");
    }
    let after_unbilled = serde_json::to_value(db.pool(None).expect("pool")).unwrap();
    assert_eq!(
        after_unbilled["held"].as_str(),
        Some("0"),
        "provably unbilled failure reasons must release holds, got {:?}",
        after_unbilled["held"]
    );

    // Ambiguous failure reasons (no usage, uncommitted) MUST remain held.
    let mut expected_held = 0;
    for (idx, reason) in [
        Some("timeout"),
        Some("transport"),
        Some("upstream_unavailable"),
        None,
    ]
    .into_iter()
    .enumerate()
    {
        let id = format!("ambig-{idx}");
        db.ledger_start(&make_rec(&id)).expect("start");
        db.ledger_admit(&id, "codex:p1", None, "gpt-5.5", Some(make_price()))
            .expect("admit");
        db.ledger_settle(&id, 1, "failed", reason, None, false)
            .expect("settle");
        expected_held += 5;
        let snap = serde_json::to_value(db.pool(None).expect("pool")).unwrap();
        assert_eq!(
            snap["held"].as_str(),
            Some(expected_held.to_string().as_str()),
            "ambiguous failure reason {:?} must remain held, got {:?}",
            reason,
            snap["held"]
        );
    }
}
