//! On-demand inspection only. Never send PR text, check output or URLs to a worker.
use serde::Serialize;
use serde_json::Value;

const QUERY: &str = r#"query($owner:String!,$name:String!,$head:String!){
 repository(owner:$owner,name:$name){
  pullRequests(states:[OPEN],headRefName:$head,first:2){nodes{
   number headRefOid isCrossRepository
   reviewThreads(first:100){pageInfo{hasNextPage} nodes{id isResolved isOutdated path line}}
   commits(last:1){nodes{commit{oid statusCheckRollup{contexts(first:100){
    pageInfo{hasNextPage} nodes{__typename ... on CheckRun{id name status conclusion} ... on StatusContext{id context state}}
   }}}}}
  }}
 }
}"#;

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Finding {
    pub id: String,
    pub label: String,
    pub thread: bool,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub number: u64,
    pub findings: Vec<Finding>,
}

pub(super) fn inspect(root: &str, branch: &str, head: &str) -> Result<Report, String> {
    let pr = super::delivery_gate::query_pr(std::path::Path::new(root), branch, None, QUERY)?;
    parse(&pr, head).map_err(str::to_owned)
}

fn rows(data: &Value) -> Result<&[Value], &'static str> {
    if data["pageInfo"]["hasNextPage"] != false {
        return Err("review-incomplete");
    }
    data["nodes"]
        .as_array()
        .map(Vec::as_slice)
        .ok_or("review-incomplete")
}

fn is_unsafe_label_char(c: char) -> bool {
    c.is_control()
        || matches!(
            c,
            '\u{061C}' | '\u{200E}' | '\u{200F}' | '\u{2028}'..='\u{202E}' | '\u{2066}'..='\u{2069}'
        )
}

fn parse(pr: &Value, head: &str) -> Result<Report, &'static str> {
    let commit = &pr["commits"]["nodes"][0]["commit"];
    if pr["isCrossRepository"] != false || pr["headRefOid"] != head || commit["oid"] != head {
        return Err("review-changed");
    }
    let number = pr["number"]
        .as_u64()
        .filter(|n| *n > 0)
        .ok_or("review-incomplete")?;
    let mut findings = Vec::new();
    let mut add = |row: &Value, thread: bool, label: String| -> Result<(), &'static str> {
        let id = row["id"]
            .as_str()
            .filter(|s| {
                !s.is_empty()
                    && s.len() <= 128
                    && s.bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"-_=".contains(&b))
            })
            .ok_or("review-incomplete")?;
        findings.push(Finding {
            id: id.into(),
            thread,
            label: label
                .chars()
                .filter(|c| !is_unsafe_label_char(*c))
                .take(180)
                .collect(),
        });
        Ok(())
    };
    let rollup = commit.get("statusCheckRollup").ok_or("review-incomplete")?;
    if !rollup.is_null() {
        for row in rows(&rollup["contexts"])? {
            let key = match row["__typename"].as_str() {
                Some("CheckRun")
                    if row["status"] == "COMPLETED"
                        && matches!(
                            row["conclusion"].as_str(),
                            Some("FAILURE" | "TIMED_OUT" | "STARTUP_FAILURE" | "ACTION_REQUIRED")
                        ) =>
                {
                    "name"
                }
                Some("StatusContext")
                    if matches!(row["state"].as_str(), Some("FAILURE" | "ERROR")) =>
                {
                    "context"
                }
                Some("CheckRun" | "StatusContext") => continue,
                _ => return Err("review-incomplete"),
            };
            add(
                row,
                false,
                row[key].as_str().ok_or("review-incomplete")?.into(),
            )?;
        }
    }
    for row in rows(&pr["reviewThreads"])? {
        if row["isResolved"] == false && row["isOutdated"] == false {
            let path = row["path"].as_str().ok_or("review-incomplete")?;
            let label = row["line"]
                .as_u64()
                .map_or_else(|| path.to_owned(), |n| format!("{path}:{n}"));
            add(row, true, label)?;
        }
    }
    Ok(Report { number, findings })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn only_current_actionable_items() {
        let mut pr = json!({"number":3,"headRefOid":"abc","isCrossRepository":false,
 "reviewThreads":{"pageInfo":{"hasNextPage":false},"nodes":[
 {"id":"T","path":"a.rs","line":5,"isResolved":false,"isOutdated":false},
 {"id":"old","isOutdated":true,"isResolved":false},{"id":"done","isResolved":true,"isOutdated":false}]},
 "commits":{"nodes":[{"commit":{"oid":"abc","statusCheckRollup":{"contexts":{"pageInfo":{"hasNextPage":false},"nodes":[
 {"__typename":"CheckRun","id":"C","name":"test","status":"COMPLETED","conclusion":"FAILURE"},
 {"__typename":"CheckRun","status":"IN_PROGRESS"},
 {"__typename":"StatusContext","id":"S","context":"build","state":"ERROR"}]}}}}]}});
        let report = parse(&pr, "abc").unwrap();
        assert_eq!(
            report
                .findings
                .iter()
                .map(|x| x.id.as_str())
                .collect::<Vec<_>>(),
            ["C", "S", "T"]
        );
        assert_eq!(report.findings[2].label, "a.rs:5");
        assert!(parse(&pr, "other").is_err());
        pr["isCrossRepository"] = json!(true);
        assert!(parse(&pr, "abc").is_err());
        pr["isCrossRepository"] = json!(false);
        pr["reviewThreads"]["pageInfo"]["hasNextPage"] = json!(true);
        assert!(parse(&pr, "abc").is_err());
    }

    #[test]
    fn strips_bidi_and_line_separator_chars_from_labels() {
        let pr = json!({
            "number": 4,
            "headRefOid": "abc",
            "isCrossRepository": false,
            "reviewThreads": {
                "pageInfo": {"hasNextPage": false},
                "nodes": [{"id": "T1", "path": "a\u{202E}txt\u{2066}.rs\u{2028}x", "line": 7, "isResolved": false, "isOutdated": false}]
            },
            "commits": {"nodes": [{"commit": {"oid": "abc", "statusCheckRollup": null}}]}
        });
        let report = parse(&pr, "abc").unwrap();
        assert_eq!(report.findings[0].label, "atxt.rsx:7");
    }
}
