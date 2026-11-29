use super::protocol::*;
use serde_json::json;

#[test]
fn normalized_literal_and_unicode_ranges() {
    assert_eq!(query_text(" Cafe\u{301} ").unwrap(), "Café");
    assert_eq!(
        highlights("🐈Cat猫CAT", "cat"),
        json!([{"start":1,"end":4},{"start":5,"end":8}])
    );
    for raw in ["q=%ff", "q=%+1", "q=a&q=b", "user_id=7", "q=%"] {
        assert!(Params::parse(Some(raw), &["q"]).is_err());
    }
}

#[test]
fn cursor_verifies_the_original_segment_and_binds_the_viewer() {
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
    use hmac::{Hmac, Mac};
    let bytes: Vec<u8> = (0..32).collect();
    let key = CursorKey::parse(&URL_SAFE_NO_PAD.encode(&bytes)).unwrap();
    let mut bind = Binding {
        resource: "search",
        viewer: "guest".into(),
        term: "café<&",
        kind: "all",
        limit: 2,
    };
    let segment =
        URL_SAFE_NO_PAD.encode(r#"[1,"search","guest","café\u003c&","all",2,["posts",0,"10"]]"#);
    let mut mac = Hmac::<sha2::Sha256>::new_from_slice(&bytes).unwrap();
    mac.update(segment.as_bytes());
    let token = format!(
        "{}.{}",
        segment,
        URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes())
    );
    let last = json!(["posts", 0, "10"]);
    assert_eq!(bind.consume(&key, &token).unwrap(), last);
    assert_eq!(bind.consume(&key, &bind.issue(&key, &last)).unwrap(), last);
    bind.viewer = "42".into();
    assert!(bind.consume(&key, &token).is_err());
}
