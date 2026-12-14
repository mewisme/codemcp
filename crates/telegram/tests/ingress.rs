//! Wire-level ingress: updates travel through the fake Bot API and the typed client before filtering.
#![cfg(feature = "fake")]

use codemcp_telegram::fake::FakeTelegram;
use codemcp_telegram::ingress::{Command, Ingress, RejectReason, classify};
use serde_json::json;

const CODE: &str = "AbCdEfGhIjKlMnOpQrStUv";

#[tokio::test]
async fn only_private_human_text_survives_the_wire() {
    let f = FakeTelegram::start("123456:TEST_fake_token_value", 777, "FakeBot").await;
    let c = f.client();
    f.push_private_message(42, &format!("/start {CODE}"));
    f.push_update(json!({"message": {
        "message_id": 2, "date": 0,
        "from": {"id": 42, "is_bot": false, "first_name": "A"},
        "chat": {"id": -100, "type": "supergroup"}, "text": format!("/start {CODE}")}}));
    f.push_update(json!({"channel_post": {
        "message_id": 3, "date": 0, "chat": {"id": -200, "type": "channel"}, "text": "/help"}}));
    f.push_update(json!({"my_chat_member": {"chat": {"id": 42, "type": "private"}}}));
    f.push_update(json!({"message": {"unexpected": "shape"}}));

    let updates = c.get_updates(0, 0, 100).await.unwrap();
    assert_eq!(updates.len(), 5);
    let verdicts: Vec<_> = updates
        .iter()
        .map(|u| classify(u, 777, "FakeBot"))
        .collect();
    let Ingress::Accepted(first) = &verdicts[0] else {
        panic!("{:?}", verdicts[0])
    };
    assert_eq!(
        first.command,
        Command::Start {
            code: Some(CODE.into()),
            malformed: false
        }
    );
    assert_eq!(verdicts[1], Ingress::Rejected(RejectReason::NotPrivate));
    assert_eq!(
        verdicts[2],
        Ingress::Rejected(RejectReason::UnsupportedKind)
    );
    assert_eq!(
        verdicts[3],
        Ingress::Rejected(RejectReason::UnsupportedKind)
    );
    assert_eq!(verdicts[4], Ingress::Rejected(RejectReason::NoPayload));
}
