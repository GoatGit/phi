use super::*;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ledger::tests::{price, req, usage};
    fn policy() -> Policy {
        Policy {
            enabled: true,
            limit: "10".into(),
            reserve: "4".into(),
            estimate: "4".into(),
            rules: vec![Rule {
                binding: "local:claude".into(),
                cap: "10".into(),
                paused: false,
            }],
            ..Default::default()
        }
    }
    fn attempt(db: &Database) -> (String, Admission) {
        let r = req(db);
        (
            r.id.clone(),
            db.ledger_admit(&r.id, "p", None, "model", Some(price()))
                .unwrap(),
        )
    }
    #[test]
    fn concurrent_holds_settle_once_and_unknown_stays_held() {
        let db = std::sync::Arc::new(Database::memory().unwrap());
        db.pool(Some(policy())).unwrap();
        let workers: Vec<_> = (0..2)
            .map(|_| {
                let db = db.clone();
                std::thread::spawn(move || attempt(&db))
            })
            .collect();
        let mut results: Vec<_> = workers.into_iter().map(|w| w.join().unwrap()).collect();
        results.sort_by_key(|x| x.1.attempt.is_none());
        let id = &results[0].0;
        assert!(results[0].1.attempt.is_some());
        assert_eq!(results[1].1.blocked.as_deref(), Some("POOL_RESERVED"));
        db.ledger_settle(id, 1, "interrupted", None, None, true)
            .unwrap();
        assert!(attempt(&db).1.blocked.is_some());
        for _ in 0..2 {
            db.ledger_settle(
                id,
                1,
                "completed",
                None,
                Some(Usage {
                    output: 0,
                    ..usage()
                }),
                true,
            )
            .unwrap();
        }
        let s = db.pool(None).unwrap();
        assert_eq!(s.spent, "1");
        assert_eq!(s.available, "5");
        assert!(attempt(&db).1.attempt.is_some());
    }
    #[test]
    fn unpriced_subscription_reserves_interactive_attempt_and_pause_is_reversible() {
        let db = Database::memory().unwrap();
        let mut p = policy();
        p.count_only = true;
        p.requests = 2;
        p.protected = 1;
        p.rules[0].paused = true;
        let mut saved = db.pool(Some(p.clone())).unwrap().policy;
        assert!(db.pool(Some(p)).is_err());
        let call = |key: &str| {
            let r = RequestRecord::new("pi", key, None);
            db.ledger_start(&r).unwrap();
            db.ledger_admit(&r.id, "pi:provider", None, "model", None)
                .unwrap()
        };
        assert_eq!(call("local:claude").blocked.as_deref(), Some("POOL_PAUSED"));
        saved.rules[0].paused = false;
        db.pool(Some(saved)).unwrap();
        assert!(call("local:claude").attempt.is_some());
        assert_eq!(call("local:claude").blocked.as_deref(), Some("POOL_WINDOW"));
        assert!(call("local:pi").attempt.is_some());
        assert_eq!(call("local:pi").blocked.as_deref(), Some("POOL_WINDOW"));
        assert_eq!(db.pool(None).unwrap().count, 2);
    }
    #[test]
    fn peak_price_applies_to_settlement_and_fallback_is_explained() {
        let db = Database::memory().unwrap();
        let mut p = policy();
        p.peak_start = 0;
        p.peak_end = 24;
        p.factor = "2".into();
        p.model = "model".into();
        p.estimate = "1".into();
        db.pool(Some(p)).unwrap();
        let (id, a) = attempt(&db);
        assert_eq!(a.attempt.unwrap().price.unwrap().multiplier, "2");
        db.ledger_settle(&id, 1, "failed", Some("HTTP_503"), Some(usage()), false)
            .unwrap();
        let second = db
            .ledger_admit(
                &id,
                "pi:second",
                Some("privateaccount1234".into()),
                "other",
                Some(price()),
            )
            .unwrap();
        assert!(second.attempt.is_some());
        let s = db.pool(None).unwrap();
        assert_eq!(s.spent, "4");
        assert_eq!(s.held, "1");
        assert_eq!(s.recent[0].reason, "SWITCH · HTTP_503");
        assert_eq!(s.recent[0].account.as_deref(), Some("…1234"));
    }
    #[test]
    fn model_peak_window_and_subscription_reset() {
        let mut p = policy();
        p.model = "model".into();
        p.peak_start = 0;
        p.peak_end = 14;
        p.factor = "2".into();
        assert_eq!(p.rate("model", 0), Decimal::from(2));
        assert_eq!(p.rate("other", 0), Decimal::ONE);
        assert_eq!(p.rate("model", 14 * 3600000), Decimal::ONE);
        p.anchor = 3600000;
        p.hours = 5;
        assert_eq!(p.window(3600000 - 1), (-14400000, 3600000));
        assert_eq!(p.window(3600000), (3600000, 21600000));
        p.factor = "1".into();
        p.requests = 1;
        let db = Database::memory().unwrap();
        db.pool(Some(p)).unwrap();
        assert!(attempt(&db).1.attempt.is_some());
        assert_eq!(attempt(&db).1.blocked.as_deref(), Some("POOL_WINDOW"));
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Rule {
    binding: String,
    cap: String,
    paused: bool,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Policy {
    #[serde(default)]
    count_only: bool,
    revision: u64,
    enabled: bool,
    limit: String,
    reserve: String,
    estimate: String,
    rules: Vec<Rule>,
    model: String,
    peak_start: u32,
    peak_end: u32,
    factor: String,
    hours: i64,
    anchor: i64,
    requests: u64,
    protected: u64,
}
impl Default for Policy {
    fn default() -> Self {
        Self {
            count_only: false,
            revision: 0,
            enabled: false,
            limit: "10".into(),
            reserve: "4".into(),
            estimate: "1".into(),
            rules: vec![],
            model: String::new(),
            peak_start: 0,
            peak_end: 14,
            factor: "1".into(),
            hours: 24,
            anchor: 0,
            requests: 0,
            protected: 0,
        }
    }
}
impl Policy {
    fn validate(&self) -> Result<(), AppError> {
        let amount = |v: &str| -> Result<Decimal, AppError> {
            let d = decimal(v)?;
            if v.len() > 24
                || d.scale() > 12
                || d < Decimal::ZERO
                || d > Decimal::from(1_000_000_000)
            {
                return Err(err("invalid pool amount"));
            }
            Ok(d)
        };
        if amount(&self.limit)? <= Decimal::ZERO
            || amount(&self.reserve)? > amount(&self.limit)?
            || amount(&self.estimate)? <= Decimal::ZERO
            || !(1..=744).contains(&self.hours)
            || !(0..=4102444800000).contains(&self.anchor)
            || (self.count_only && self.requests == 0)
            || self.protected > self.requests
            || self.requests > 1_000_000_000
            || self.peak_start >= 24
            || self.peak_end > 24
            || self.peak_start == self.peak_end
            || amount(&self.factor)? < Decimal::ONE
            || amount(&self.factor)? > Decimal::from(100)
            || (amount(&self.factor)? != Decimal::ONE && self.model.trim().is_empty())
            || self.model.len() > 200
            || self.rules.len() > 256
        {
            return Err(err("invalid dispatch policy"));
        }
        let mut seen = std::collections::HashSet::new();
        for r in &self.rules {
            if r.binding.is_empty()
                || r.binding.len() > 256
                || !seen.insert(&r.binding)
                || amount(&r.cap)? <= Decimal::ZERO
            {
                return Err(err("invalid binding limit"));
            }
        }
        Ok(())
    }
    fn window(&self, at: i64) -> (i64, i64) {
        let period = self.hours * 3600000;
        let start = at - (at - self.anchor).rem_euclid(period);
        (start, start + period)
    }
    fn rate(&self, model: &str, at: i64) -> Decimal {
        let hour = at.div_euclid(3600000).rem_euclid(24) as u32;
        let (a, b) = (self.peak_start, self.peak_end);
        if self.model.trim() == model.trim()
            && (if a < b {
                hour >= a && hour < b
            } else {
                hour >= a || hour < b
            })
        {
            Decimal::from_str(&self.factor).expect("validated multiplier")
        } else {
            Decimal::ONE
        }
    }
}
fn policy(c: &Connection) -> Result<Policy, AppError> {
    let raw: Option<String> = c
        .query_row(
            "SELECT payload FROM dispatch_policy WHERE singleton=1",
            [],
            |r| r.get(0),
        )
        .optional()
        .map_err(err)?;
    let p: Policy = raw.map(decode).transpose()?.unwrap_or_default();
    p.validate()?;
    Ok(p)
}
#[derive(Default)]
struct Counts {
    spent: Decimal,
    held: Decimal,
    count: u64,
    by_key: BTreeMap<String, Decimal>,
    calls: BTreeMap<String, u64>,
}
fn counts(c: &Connection, start: i64, end: i64) -> Result<Counts, AppError> {
    let mut q=c.prepare("SELECT binding,estimate,actual FROM dispatch_log WHERE attempt IS NOT NULL AND ts>=?1 AND ts<?2").map_err(err)?;
    let mut rows = q.query(params![start, end]).map_err(err)?;
    let mut t = Counts::default();
    while let Some(row) = rows.next().map_err(err)? {
        let key: String = row.get(0).map_err(err)?;
        let actual: Option<String> = row.get(2).map_err(err)?;
        let (cost, total) = match actual {
            Some(v) => (decimal(&v)?, &mut t.spent),
            None => (
                decimal(&row.get::<_, String>(1).map_err(err)?)?,
                &mut t.held,
            ),
        };
        *total = total
            .checked_add(cost)
            .ok_or_else(|| err("pool overflow"))?;
        *t.calls.entry(key.clone()).or_default() += 1;
        let entry = t.by_key.entry(key).or_default();
        *entry = entry
            .checked_add(cost)
            .ok_or_else(|| err("binding overflow"))?;
        t.count += 1;
    }
    Ok(t)
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Decision {
    #[serde(default)]
    count_only: bool,
    request: String,
    model: String,
    provider: String,
    account: Option<String>,
    reason: String,
    estimate: String,
    available: String,
    at: i64,
    rate: String,
    binding: String,
    actual: Option<String>,
    outcome: Option<String>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub policy: Policy,
    spent: String,
    held: String,
    available: String,
    reset: i64,
    count: u64,
    by_key: BTreeMap<String, String>,
    calls: BTreeMap<String, u64>,
    recent: Vec<Decision>,
}
fn usd(v: Decimal) -> String {
    v.normalize().to_string()
}
impl Database {
    pub fn pool(&self, update: Option<Policy>) -> Result<Snapshot, AppError> {
        let mut conn = lock_conn!(self.conn);
        let tx = conn.transaction().map_err(err)?;
        let mut p = policy(&tx)?;
        if let Some(mut next) = update {
            next.validate()?;
            if next.revision != p.revision {
                return Err(err("stale policy"));
            }
            next.revision += 1;
            tx.execute(
                "INSERT OR REPLACE INTO dispatch_policy(singleton,payload) VALUES(1,?1)",
                [json(&next)?],
            )
            .map_err(err)?;
            p = next;
        }
        let (start, reset) = p.window(Utc::now().timestamp_millis());
        let t = counts(&tx, start, reset)?;
        let mut recent = Vec::new();
        {
            let mut stmt=tx.prepare("SELECT d.payload,d.actual,a.payload FROM dispatch_log d LEFT JOIN route_attempts a ON a.request_id=d.request_id AND a.attempt_no=d.attempt ORDER BY d.seq DESC LIMIT 30").map_err(err)?;
            let mut rows = stmt.query([]).map_err(err)?;
            while let Some(row) = rows.next().map_err(err)? {
                let mut d: Decision = decode(row.get(0).map_err(err)?)?;
                d.actual = row.get(1).map_err(err)?;
                if let Some(raw) = row.get::<_, Option<String>>(2).map_err(err)? {
                    let a: Attempt = decode(raw)?;
                    d.outcome = Some(a.reason_code.unwrap_or(a.state));
                }
                recent.push(d)
            }
        }
        tx.commit().map_err(err)?;
        let available = decimal(&p.limit)?
            .checked_sub(decimal(&p.reserve)?)
            .and_then(|v| v.checked_sub(t.spent))
            .and_then(|v| v.checked_sub(t.held))
            .unwrap_or(Decimal::ZERO)
            .max(Decimal::ZERO);
        Ok(Snapshot {
            available: usd(available),
            policy: p,
            reset,
            count: t.count,
            spent: usd(t.spent),
            held: usd(t.held),
            calls: t.calls,
            by_key: t.by_key.into_iter().map(|(k, v)| (k, usd(v))).collect(),
            recent,
        })
    }
}
#[allow(clippy::too_many_arguments)]
pub(super) fn check(
    tx: &Transaction<'_>,
    r: &RequestRecord,
    model: &str,
    provider: &str,
    account: Option<&str>,
    price: &mut Option<PriceSnapshot>,
    blocked: &mut Option<String>,
    no: u64,
) -> Result<(), AppError> {
    let p = policy(tx)?;
    if !p.enabled {
        return Ok(());
    }
    let now = Utc::now().timestamp_millis();
    let (start, end) = p.window(now);
    let t = counts(tx, start, end)?;
    let rule = p.rules.iter().find(|b| b.binding == r.binding_id);
    let mut free = decimal(&p.limit)?
        .checked_sub(t.spent)
        .and_then(|v| v.checked_sub(t.held))
        .ok_or_else(|| err("pool overflow"))?;
    if let Some(b) = rule {
        let pool_free = free
            .checked_sub(decimal(&p.reserve)?)
            .ok_or_else(|| err("pool overflow"))?;
        let key_free = decimal(&b.cap)?
            .checked_sub(t.by_key.get(&b.binding).copied().unwrap_or_default())
            .ok_or_else(|| err("binding overflow"))?;
        free = pool_free.min(key_free);
    }
    let remaining = p
        .requests
        .saturating_sub(if rule.is_some() { p.protected } else { 0 })
        .saturating_sub(t.count);
    let rate = if p.count_only {
        Decimal::ONE
    } else {
        p.rate(model, now)
    };
    let multiplier = price
        .as_ref()
        .map(|v| decimal(&v.multiplier))
        .transpose()?
        .unwrap_or(Decimal::ONE)
        .checked_mul(rate)
        .ok_or_else(|| err("price overflow"))?;
    let estimate = decimal(&p.estimate)?
        .checked_mul(multiplier)
        .ok_or_else(|| err("estimate overflow"))?;
    if let Some(v) = price {
        v.multiplier = usd(multiplier)
    }
    if blocked.is_none() {
        *blocked = if rule.is_some_and(|b| b.paused) {
            Some("POOL_PAUSED".into())
        } else if !p.count_only && price.is_none() {
            Some("UNPRICED".into())
        } else if p.requests > 0
            && t.count >= p.requests - if rule.is_some() { p.protected } else { 0 }
        {
            Some("POOL_WINDOW".into())
        } else if !p.count_only && estimate > free {
            Some("POOL_RESERVED".into())
        } else {
            None
        };
    }
    let reason = if let Some(code) = blocked.as_ref() {
        code.clone()
    } else if no > 1 {
        let raw: String = tx
            .query_row(
                "SELECT payload FROM route_attempts WHERE request_id=?1 AND attempt_no=?2",
                params![r.id, no - 1],
                |row| row.get(0),
            )
            .map_err(err)?;
        let prev: Attempt = decode(raw)?;
        format!(
            "{} · {}",
            if prev.provider_id != provider
                || prev.model != model
                || prev.account_id.as_deref() != account
            {
                "SWITCH"
            } else {
                "RETRY"
            },
            prev.reason_code.unwrap_or(prev.state)
        )
    } else {
        "ADMIT".into()
    };
    let d = Decision {
        count_only: p.count_only,
        request: r.id.clone(),
        model: model.into(),
        provider: provider.into(),
        account: account.map(|a| {
            format!(
                "…{}",
                a.chars()
                    .skip(a.chars().count().saturating_sub(4).max(1))
                    .collect::<String>()
            )
        }),
        binding: r.binding_id.clone(),
        reason,
        estimate: if p.count_only {
            "0".into()
        } else {
            usd(estimate)
        },
        available: if p.count_only {
            remaining.to_string()
        } else {
            usd(free)
        },
        at: now,
        rate: usd(rate),
        actual: None,
        outcome: None,
    };
    tx.execute("INSERT INTO dispatch_log(ts,request_id,attempt,binding,estimate,payload) VALUES(?1,?2,?3,?4,?5,?6)",params![now,r.id,blocked.is_none().then_some(no),r.binding_id,d.estimate,json(&d)?]).map_err(err)?;
    Ok(())
}
