use super::protocol::{highlights, nfc, TYPES};
use crate::db::oracle::DbError;
use oracle::Connection;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};

const USERS:&str="WITH eligible AS (
 SELECT u.user_id FROM n_users u WHERE u.is_active=1 AND u.status='active'
 AND NOT EXISTS (SELECT 1 FROM n_user_blocks b WHERE
 (b.user_id=:viewer AND b.target_user_id=u.user_id) OR (b.user_id=u.user_id AND b.target_user_id=:viewer))
 AND NOT EXISTS (SELECT 1 FROM n_user_mutes m WHERE m.user_id=:viewer AND m.target_user_id=u.user_id
 AND (m.expires_at IS NULL OR m.expires_at>CURRENT_TIMESTAMP)))";
const POSTS:&str=", visible_posts AS (SELECT p.post_id,p.content,
 CASE WHEN p.visibility='public' AND fn_can_view_post(NULL,p.post_id)=1 THEN 1 ELSE 0 END AS public_hit
 FROM n_posts p JOIN eligible e ON e.user_id=p.author_id
 WHERE p.is_deleted=0 AND fn_can_view_post(:viewer,p.post_id)=1)";

struct Label {
    id: String,
    text: String,
    public: bool,
    preference: u8,
}

// Only static SQL fragments are interpolated. The ASCII prefilter binds an escaped LIKE
// pattern; long and non-ASCII labels receive the exact full-text NFC check in Rust.
fn scan(
    c: &Connection,
    viewer: Option<i64>,
    kind: usize,
    term: &str,
    ids: Option<&str>,
    mut visit: impl FnMut(Label),
) -> Result<(), DbError> {
    let (cte,select,field)=match kind {
        0=>(POSTS,"SELECT TO_CHAR(p.post_id) id,p.content label,p.public_hit,0 pref FROM visible_posts p","DBMS_LOB.SUBSTR(label,500,1)"),
        1=>("","SELECT TO_CHAR(u.user_id) id,u.username label,1 public_hit,0 pref FROM v_user_profile_public u JOIN eligible e ON e.user_id=u.user_id UNION ALL
            SELECT TO_CHAR(u.user_id),u.display_name,1,1 FROM v_user_profile_public u JOIN eligible e ON e.user_id=u.user_id","label"),
        2=>("","SELECT TO_CHAR(g.group_id) id,g.group_name label,CASE WHEN g.privacy='public' THEN 1 ELSE 0 END public_hit,0 pref
            FROM n_groups g JOIN eligible e ON e.user_id=g.owner_id WHERE g.is_active=1 AND g.is_deleted=0 AND
            (g.privacy='public' OR EXISTS (SELECT 1 FROM n_group_members m WHERE m.group_id=g.group_id AND m.user_id=:viewer AND m.status='active'))","label"),
        3=>(POSTS,"SELECT t.name id,t.name label,MAX(p.public_hit) public_hit,0 pref FROM n_tags t
            JOIN n_post_tags pt ON pt.tag_id=t.tag_id JOIN visible_posts p ON p.post_id=pt.post_id GROUP BY t.name","label"),
        _=>return Err(DbError::SchemaNotReady)
    };
    let extra = if kind == 0 {
        "OR DBMS_LOB.GETLENGTH(label)>500"
    } else {
        ""
    };
    let id_filter = if ids.is_some() {
        "AND id IN (SELECT value_id FROM JSON_TABLE(:ids, '$[*]' COLUMNS (value_id VARCHAR2(4000) PATH '$')))"
    } else {
        ""
    };
    let sql = format!(
        r"{USERS}{cte}, labels AS ({select})
        SELECT id,label,public_hit,pref FROM labels WHERE label IS NOT NULL AND
        (TRANSLATE({field},'ABCDEFGHIJKLMNOPQRSTUVWXYZ','abcdefghijklmnopqrstuvwxyz') LIKE :pattern ESCAPE '\'
        OR ASCIISTR({field})<>{field} {extra}) {id_filter} ORDER BY id"
    );
    let escaped = term
        .replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_");
    let pattern = format!("%{escaped}%");
    let mut binds: Vec<(&str, &dyn oracle::sql_type::ToSql)> =
        vec![("viewer", &viewer), ("pattern", &pattern)];
    if ids.is_some() {
        binds.push(("ids", &ids));
    }
    for row in c.query_named(&sql, &binds)? {
        let row = row?;
        let raw: String = row.get(1)?;
        let text = nfc(&raw);
        let id = if kind == 3 {
            nfc(row.get::<_, String>(0)?.trim_start_matches('#'))
        } else {
            row.get(0)?
        };
        if !id.is_empty() && text.to_ascii_lowercase().contains(term) {
            visit(Label {
                id,
                text,
                public: row.get::<_, i32>(2)? == 1,
                preference: row.get(3)?,
            });
        }
    }
    Ok(())
}

#[derive(Clone, PartialEq, Eq, PartialOrd, Ord)]
enum Id {
    Numeric(u64),
    Tag(String),
}
#[derive(Clone, PartialEq, Eq, PartialOrd, Ord)]
struct Position(usize, u8, Id);
impl Position {
    fn new(kind: usize, class: u8, id: &str) -> Result<Self, DbError> {
        let id = if kind == 3 {
            Id::Tag(id.to_owned())
        } else {
            Id::Numeric(id.parse().map_err(|_| DbError::SchemaNotReady)?)
        };
        Ok(Self(kind, class, id))
    }
    fn wire(&self) -> Value {
        let id = match &self.2 {
            Id::Numeric(n) => n.to_string(),
            Id::Tag(s) => s.clone(),
        };
        json!([TYPES[self.0], self.1, id])
    }
    fn from_wire(value: &Value) -> Result<Self, DbError> {
        let kind = TYPES
            .iter()
            .position(|&t| value[0].as_str() == Some(t))
            .ok_or(DbError::SchemaNotReady)?;
        Self::new(
            kind,
            value[1].as_u64().ok_or(DbError::SchemaNotReady)? as u8,
            value[2].as_str().ok_or(DbError::SchemaNotReady)?,
        )
    }
}
fn class(label: &str, term: &str) -> u8 {
    if label == term {
        0
    } else if label.starts_with(term) {
        1
    } else {
        2
    }
}
fn snapshot(c: &Connection) -> Result<(), DbError> {
    c.execute("SET TRANSACTION READ ONLY", &[])?;
    Ok(())
}

pub struct Page {
    pub data: Value,
    pub last: Option<Value>,
    pub source: Option<(String, String)>,
}

pub fn search(
    c: &Connection,
    viewer: Option<i64>,
    term: &str,
    selected: &str,
    limit: usize,
    after: Option<&Value>,
) -> Result<Page, DbError> {
    snapshot(c)?;
    let after = after.map(Position::from_wire).transpose()?;
    let mut counts = BTreeMap::new();
    let mut sections = BTreeMap::new();
    let mut page = BTreeMap::new();
    let mut source: Option<Position> = None;
    for (kind, name) in TYPES.iter().copied().enumerate() {
        sections.insert(name, Vec::new());
        let mut count = 0;
        let mut accept =
            |id: String, (rank, _, label, public): (u8, u8, String, bool)| -> Result<(), DbError> {
                count += 1;
                let pos = Position::new(kind, rank, &id)?;
                if public && source.as_ref().is_none_or(|s| &pos < s) {
                    source = Some(pos.clone());
                }
                if after.as_ref().is_some_and(|a| &pos <= a) {
                    return Ok(());
                }
                if page.len() > limit && page.last_key_value().is_some_and(|(k, _)| k <= &pos) {
                    return Ok(());
                }
                page.insert(pos, (id, label));
                if page.len() > limit + 1 {
                    page.pop_last();
                }
                Ok(())
            };
        if selected == "all" || selected == name {
            let mut pending: Option<(String, (u8, u8, String, bool))> = None;
            let mut tags = BTreeMap::new();
            let mut failure = Ok(());
            scan(c, viewer, kind, term, None, |label| {
                let hit = (
                    class(&label.text.to_ascii_lowercase(), term),
                    label.preference,
                    label.text,
                    label.public,
                );
                if kind == 3 {
                    tags.entry(label.id)
                        .and_modify(|old: &mut (u8, u8, String, bool)| {
                            let public = old.3 || hit.3;
                            if hit < *old {
                                *old = hit.clone();
                            }
                            old.3 = public;
                        })
                        .or_insert(hit);
                    return;
                }
                if let Some((id, prior)) = pending.as_mut() {
                    if id == &label.id {
                        if hit < *prior {
                            *prior = hit;
                        }
                        return;
                    }
                }
                if let Some((id, prior)) = pending.replace((label.id, hit)) {
                    if failure.is_ok() {
                        failure = accept(id, prior);
                    }
                }
            })?;
            failure?;
            if let Some((id, prior)) = pending {
                accept(id, prior)?;
            }
            for (id, hit) in tags {
                accept(id, hit)?;
            }
        }
        counts.insert(name, count);
    }
    let more = page.len() > limit;
    if more {
        page.pop_last();
    }
    let last = page
        .last_key_value()
        .filter(|_| more)
        .map(|(p, _)| p.wire());
    for (pos, (id, label)) in page {
        sections
            .get_mut(TYPES[pos.0])
            .expect("known section")
            .push(json!({"id":id,"label":label,"highlights":highlights(&label,term)}));
    }
    let source = source.map(|p| {
        let wire = p.wire();
        (TYPES[p.0].to_owned(), wire[2].as_str().unwrap().to_owned())
    });
    Ok(Page {
        data: json!({"counts":counts,"sections":sections}),
        last,
        source,
    })
}

pub fn suggest(
    c: &Connection,
    viewer: Option<i64>,
    term: &str,
    limit: usize,
) -> Result<Value, DbError> {
    snapshot(c)?;
    let mut labels = BTreeMap::<String, String>::new();
    for kind in 0..TYPES.len() {
        scan(c, viewer, kind, term, None, |r| {
            let key = r.text.to_ascii_lowercase();
            if key.starts_with(term) {
                labels
                    .entry(key)
                    .and_modify(|s| {
                        if r.text.as_str() < s.as_str() {
                            *s = r.text.clone();
                        }
                    })
                    .or_insert(r.text);
                if labels.len() > limit {
                    labels.pop_last();
                }
            }
        })?;
    }
    Ok(Value::Array(
        labels
            .into_values()
            .map(|text| json!({"text":text,"highlights":highlights(&text,term)}))
            .collect(),
    ))
}

// Group all events referencing the same source before rechecking its current labels.
pub type Events = BTreeMap<(String, String), BTreeMap<String, u64>>;
pub fn recheck(
    c: &Connection,
    viewer: Option<i64>,
    events: Events,
    limit: usize,
) -> Result<Value, DbError> {
    snapshot(c)?;
    let mut counts = BTreeMap::<String, u64>::new();
    for (kind, name) in TYPES.iter().copied().enumerate() {
        let ids: Vec<_> = events
            .keys()
            .filter(|(t, _)| t == name)
            .map(|(_, id)| id)
            .collect();
        let mut seen = BTreeSet::new();
        for batch in ids.chunks(32) {
            let selected = json!(batch).to_string();
            // Tag IDs are NFC; legacy spellings may differ in the source table.
            let selected = (kind != 3).then_some(selected.as_str());
            scan(c, viewer, kind, "", selected, |r| {
                if !r.public {
                    return;
                }
                if let Some(terms) = events.get(&(name.to_owned(), r.id.clone())) {
                    let label = r.text.to_ascii_lowercase();
                    for (term, n) in terms {
                        if label.contains(term) && seen.insert((r.id.clone(), term.clone())) {
                            *counts.entry(term.clone()).or_default() += n;
                        }
                    }
                }
            })?;
            if kind == 3 {
                break;
            }
        }
    }
    let mut ranked: Vec<_> = counts.into_iter().collect();
    ranked.sort_unstable_by(|(a, n), (b, m)| m.cmp(n).then_with(|| a.cmp(b)));
    Ok(Value::Array(
        ranked
            .into_iter()
            .take(limit)
            .map(|(term, count)| json!({"term":term,"count":count}))
            .collect(),
    ))
}
