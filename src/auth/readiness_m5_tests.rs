use super::*;
use sha2::{Digest, Sha256};

#[test]
fn related_features_share_m5_checksums_but_have_separate_steps() {
    let primary = catalog("b31-persistence").unwrap();
    let checksums: BTreeMap<String, String> =
        serde_json::from_value(primary["migrationChecksums"].clone()).unwrap();
    let mut hash = Sha256::new();
    for (id, checksum) in &checksums {
        hash.update(format!("{id}\t{checksum}\n"));
    }
    assert_eq!(format!("{:x}", hash.finalize()), M5_PIN);
    for (name, count) in [("knowledge-index-outbox", 3), ("push-delivery", 7)] {
        let related = catalog(name).unwrap();
        assert_eq!(related["feature"]["id"], name);
        assert_eq!(related["migrationChecksums"], primary["migrationChecksums"]);
        assert_eq!(array(&related["feature"], "steps").unwrap().len(), count);
    }
    let mut broken = primary;
    broken["relatedFeatures"][0]["steps"][0]["id"] = json!("unknown");
    assert!(prepare_b31(&mut broken, "knowledge-index-outbox").is_err());
}

#[test]
fn knowledge_digest_requires_a_case_sensitive_lowercase_hex_check() {
    let spec = catalog("knowledge-index-outbox").unwrap();
    let table = &spec["feature"]["steps"][0];
    let check = array(table, "constraints")
        .unwrap()
        .iter()
        .find(|c| c["name"] == "CK_KIO_DIGEST")
        .unwrap();
    let mut row = json!({"CONSTRAINT_TYPE":"C","STATUS":"ENABLED","VALIDATED":"VALIDATED",
        "SEARCH_CONDITION_VC":"REGEXP_LIKE(\"VERSION_DIGEST\",'^[0-9a-f]{64}$','c')"});
    assert!(matches_constraint(check, &row));
    row["SEARCH_CONDITION_VC"] = json!("REGEXP_LIKE(VERSION_DIGEST,'^[0-9a-f]{64}$','i')");
    assert!(!matches_constraint(check, &row));
    let column = array(table, "columns")
        .unwrap()
        .iter()
        .find(|c| c["name"] == "VERSION_DIGEST")
        .unwrap();
    let mut digest = json!({"DATA_TYPE":"VARCHAR2","CHAR_LENGTH":64,"NULLABLE":"N"});
    assert!(matches_column(column, &digest));
    digest["NULLABLE"] = json!("Y");
    assert!(!matches_column(column, &digest));
}

#[test]
fn push_inline_check_and_byte_semantics_are_enforced() {
    let spec = catalog("push-delivery").unwrap();
    let steps = &spec["feature"]["steps"];
    assert_eq!(steps[1]["id"], "p4-d3-push-device-col-v1");
    assert_eq!(
        spec["migrationChecksums"]["p4-d3-push-device-col-v1"],
        "06a6652c4d7f71088041835f358199a45d30cf4873b189d24df96ba976a4e2c8"
    );
    let mut actual = json!({
        "columns":[
            {"COLUMN_NAME":"PLATFORM","DATA_TYPE":"VARCHAR2","CHAR_LENGTH":16,
             "NULLABLE":"N","DATA_DEFAULT":"'web_push'"},
            {"COLUMN_NAME":"DEVICE_TOKEN","DATA_TYPE":"VARCHAR2","CHAR_USED":"B",
             "DATA_LENGTH":4000,"NULLABLE":"Y"}
        ],
        "constraints":[{"CONSTRAINT_NAME":"SYS_C42","CONSTRAINT_TYPE":"C",
            "STATUS":"ENABLED","VALIDATED":"VALIDATED",
            "SEARCH_CONDITION_VC":"(\"PLATFORM\" IN ('apns','web_push','fcm'))"}]
    });
    assert!(matches_table(&steps[0], &actual));
    actual["constraints"][0]["STATUS"] = json!("DISABLED");
    assert!(!matches_table(&steps[0], &actual));
    actual["constraints"][0]["STATUS"] = json!("ENABLED");
    actual["constraints"][0]["SEARCH_CONDITION_VC"] = json!("platform IN ('web_push','fcm')");
    assert!(!matches_table(&steps[0], &actual));

    let mut token = steps[1].clone();
    assert!(matches_table(&token, &actual));
    token["columns"][0]["type"] = json!("VARCHAR2(4000 BYTE)");
    assert!(matches_table(&token, &actual));
    actual["columns"][1]["CHAR_USED"] = json!("C");
    assert!(!matches_table(&token, &actual));
    actual["columns"][1]["CHAR_USED"] = json!("B");
    actual["columns"][1]["DATA_LENGTH"] = json!(3999);
    assert!(!matches_table(&token, &actual));
}

#[test]
fn device_token_index_is_global_and_unique() {
    let push = catalog("push-delivery").unwrap();
    let index = &push["feature"]["steps"][2];
    let spec = json!({"feature":{"id":"push-delivery","steps":[index]}});
    let mut snapshot = json!({
        "owner":{"user":"NEKO","schema":"NEKO"},"ledgerPresent":false,"tables":{},
        "indexes":{"UQ_PUSH_DEVICE_TOKEN":{"TABLE_NAME":"N_PUSH_SUBSCRIPTIONS",
            "UNIQUENESS":"UNIQUE","STATUS":"VALID",
            "columns":[{"COLUMN_NAME":"DEVICE_TOKEN","DESCEND":"ASC"}]}}
    });
    assert!(validate_catalog_snapshot(&snapshot, &spec).is_ok());
    snapshot["indexes"]["UQ_PUSH_DEVICE_TOKEN"]["UNIQUENESS"] = json!("NONUNIQUE");
    assert!(validate_catalog_snapshot(&snapshot, &spec).is_err());
    let actual = &mut snapshot["indexes"]["UQ_PUSH_DEVICE_TOKEN"];
    actual["UNIQUENESS"] = json!("UNIQUE");
    actual["columns"]
        .as_array_mut()
        .unwrap()
        .push(json!({"COLUMN_NAME":"USER_ID","DESCEND":"ASC"}));
    assert!(validate_catalog_snapshot(&snapshot, &spec).is_err());
}
