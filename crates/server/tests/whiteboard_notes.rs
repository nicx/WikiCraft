mod common;

use common::spawn;
use serde_json::{Value, json};
use uuid::Uuid;

#[tokio::test(flavor = "multi_thread")]
async fn drafts_are_private_and_reveal_is_attributed_without_duplicates() {
    let app = spawn().await;
    let owner = app.setup().await;
    let (starter, starter_id) = app.user(&owner, "facilitator@example.test", "member").await;
    let (writer, writer_id) = app.user(&owner, "participant@example.test", "member").await;
    let (viewer, _) = app.user(&owner, "viewer@example.test", "member").await;
    let owner_id = app.get(&owner, "/me").await.1["user"]["id"].clone();
    assert_eq!(app.post(&owner, "/spaces", json!({"key": "NOTES", "name": "Notes", "defaultRole": "viewer"})).await.0, 201);
    assert_eq!(
        app.put(
            &owner,
            "/spaces/NOTES/permissions",
            json!({"defaultRole": "viewer", "grants": [
            {"subjectType": "user", "subjectId": starter_id, "role": "editor"},
            {"subjectType": "user", "subjectId": writer_id, "role": "editor"},
                {"subjectType": "user", "subjectId": owner_id, "role": "admin"}
            ]})
        )
        .await
        .0,
        204
    );
    let scene = json!({"type": "excalidraw", "version": 2, "elements": [{"id": "panel", "type": "rectangle", "index": "a1", "x": 0, "y": -100, "width": 368, "height": 460}], "files": {}});
    let content = json!({"type": "doc", "content": [{"type": "drawing", "attrs": {"scene": scene.to_string()}}]});
    let (status, board) = app.post(&owner, "/pages", json!({"spaceKey": "NOTES", "kind": "whiteboard", "title": "Retro", "content": content})).await;
    assert_eq!(status, 201, "{board}");
    let page = format!("/pages/{}", board["id"].as_str().unwrap());
    let url = format!("{page}/private-notes");
    let start = json!({"action": "start", "anonymous": true});
    assert_eq!(app.get(&viewer, &url).await.0, 403);
    assert_eq!(app.post(&viewer, &url, start.clone()).await.0, 403);
    let (status, round) = app.post(&starter, &url, start.clone()).await;
    assert_eq!(status, 200, "{round}");
    assert!(round["canModerate"].as_bool().unwrap());
    let id = &round["id"];
    let reveal = json!({"action": "reveal", "roundId": id});
    assert_eq!(app.post(&starter, &url, reveal.clone()).await.0, 409);
    assert_eq!(app.get(&starter, &url).await.1["status"], "open");
    let note_id = Uuid::new_v4();
    let style = json!({"shape": {"width": 265, "height": 142, "backgroundColor": "#a5d8ff", "opacity": 60}, "label": {"fontSize": 22, "textAlign": "left"}});
    let save = json!({"action": "save", "roundId": id, "noteId": note_id, "text": "Keep focused workshop time", "x": 182.5, "y": -72.25,
        "appearance": {"shape": {"width": 265, "height": 142, "backgroundColor": "#a5d8ff", "opacity": 60, "authorId": writer_id, "frameId": "panel"}, "label": {"fontSize": 22, "textAlign": "left"}}});
    let (status, snapshot) = app.post(&writer, &url, save.clone()).await;
    assert_eq!(status, 200, "{snapshot}");
    assert_eq!(snapshot["notes"], json!([{"id": note_id, "text": "Keep focused workshop time", "x": 182.5, "y": -72.25, "appearance": style}]));
    assert_eq!(app.get(&writer, &url).await.1, snapshot);
    assert_eq!(app.get(&starter, &url).await.1["notes"], json!([]));
    assert_eq!(app.get(&owner, &url).await.1["notes"], json!([]));
    assert_eq!(app.post(&starter, &url, save.clone()).await.0, 403);
    let before = app.get(&viewer, &page).await.1;
    assert!(!before["content"].to_string().contains("focused"));
    assert_eq!(before["version"], 1);

    assert_eq!(app.post(&writer, &url, reveal.clone()).await.0, 403);
    let (a, b) = tokio::join!(app.post(&owner, &url, reveal.clone()), app.post(&owner, &url, reveal.clone()));
    assert_eq!(a.0, 200, "{a:?}");
    assert_eq!(b.0, 200, "{b:?}");
    assert_eq!(app.post(&writer, &url, save).await.0, 409);
    let revealed = app.get(&viewer, &page).await.1;
    let scene: Value = serde_json::from_str(revealed["content"]["content"][0]["attrs"]["scene"].as_str().unwrap()).unwrap();
    let elements = scene["elements"].as_array().unwrap();
    assert_eq!(elements.len(), 3);
    assert_eq!(elements[0]["id"], "panel");
    assert_eq!(elements[1]["type"], "rectangle");
    assert_eq!(elements[2]["type"], "text");
    assert_eq!(elements[1]["width"], 265);
    assert_eq!(elements[1]["height"], 142);
    assert_eq!(elements[1]["backgroundColor"], "#a5d8ff");
    assert_eq!(elements[1]["opacity"], 60);
    assert_eq!(elements[2]["fontSize"], 22);
    assert_eq!(elements[2]["textAlign"], "left");
    assert!(elements[1]["frameId"].is_null());
    assert!(elements[1].get("authorId").is_none());
    assert!(elements.iter().any(|n| n["originalText"] == "Keep focused workshop time"));
    assert!(elements.iter().any(|n| n["type"] == "rectangle" && n["x"] == 182.5 && n["y"] == -72.25));
    assert!(!scene.to_string().contains("participant"));
    assert!(!scene.to_string().contains(&note_id.to_string()));
    assert_eq!(revealed["version"], 2);
    let (status, retried) = app.post(&owner, &url, reveal).await;
    assert_eq!(status, 200);
    assert_eq!(retried["revealedIds"].as_array().unwrap().len(), 1);
    assert_eq!(app.get(&viewer, &page).await.1["content"], revealed["content"]);

    let (_, next) = app.post(&starter, &url, json!({"action": "start", "anonymous": false})).await;
    assert_eq!(next["anonymous"], false);
    let next_id = &next["id"];
    let save_named = json!({"action": "save", "roundId": next_id, "noteId": Uuid::new_v4(), "text": "Pair on reviews", "x": 320, "y": 80});
    assert_eq!(app.post(&writer, &url, save_named).await.0, 200);
    let cancel = json!({"action": "cancel", "roundId": next_id});
    assert_eq!(app.post(&writer, &url, cancel.clone()).await.0, 403);
    assert_eq!(app.post(&starter, &url, cancel).await, (200, Value::Null));
    assert_eq!(app.get(&writer, &url).await, (200, Value::Null));
    assert_eq!(app.get(&viewer, &page).await.1["content"], revealed["content"]);

    let (_, named) = app.post(&starter, &url, json!({"action": "start", "anonymous": false})).await;
    let named_id = &named["id"];
    let save_named = json!({"action": "save", "roundId": named_id, "noteId": Uuid::new_v4(), "text": "Pair on reviews", "x": 182.5, "y": -72.25,
        "appearance": {"shape": {"height": 48}, "label": {"height": 18, "text": "Not the saved body"}}});
    assert_eq!(app.post(&writer, &url, save_named).await.0, 200);
    assert_eq!(app.post(&starter, &url, json!({"action": "reveal", "roundId": named_id})).await.0, 200);
    let named_page = app.get(&viewer, &page).await.1;
    let scene: Value = serde_json::from_str(named_page["content"]["content"][0]["attrs"]["scene"].as_str().unwrap()).unwrap();
    let elements = scene["elements"].as_array().unwrap();
    let label = elements.iter().find(|n| n["originalText"] == "Pair on reviews").unwrap();
    assert_eq!(label["text"], "Pair on reviews");
    let sticky = elements.iter().find(|n| n["id"] == label["containerId"]).unwrap();
    assert_eq!(label["height"], 18);
    assert_eq!(sticky["height"], 48);
    assert_eq!(sticky["customData"]["wikiStickyAuthor"], "participant");
    assert_eq!(elements.iter().filter(|n| n["type"] == "rectangle" && n["x"] == 182.5 && n["y"] == -72.25).count(), 2);

    let (_, coincident) = app.post(&starter, &url, start).await;
    let round_id = &coincident["id"];
    for (user, text, x) in [(&starter, "One", 640.0), (&writer, "Two", 640.0), (&writer, "Three", 640.0), (&starter, "Nearby", 639.0)] {
        let draft = json!({"action": "save", "roundId": round_id, "noteId": Uuid::new_v4(), "text": text, "x": x, "y": 50.0,
            "appearance": {"label": {"x": x + 9.0, "y": 62.0}}});
        assert_eq!(app.post(user, &url, draft).await.0, 200);
    }
    assert_eq!(app.post(&starter, &url, json!({"action": "reveal", "roundId": round_id})).await.0, 200);
    let coincident_page = app.get(&viewer, &page).await.1;
    let scene: Value = serde_json::from_str(coincident_page["content"]["content"][0]["attrs"]["scene"].as_str().unwrap()).unwrap();
    let elements = scene["elements"].as_array().unwrap();
    let position = |text| {
        let label = elements.iter().find(|n| n["originalText"] == text).unwrap();
        let shape = elements.iter().find(|n| n["id"] == label["containerId"]).unwrap();
        let (x, y) = (shape["x"].as_f64().unwrap(), shape["y"].as_f64().unwrap());
        assert_eq!(label["x"], x + 9.0);
        assert_eq!(label["y"], y + 12.0);
        (x, y)
    };
    assert_ne!(position("One"), position("Two"));
    assert_eq!(position("Two"), position("Three"));
    assert_eq!(position("Nearby"), (639.0, 50.0));
    assert!(position("One") == (640.0, 50.0) || position("Two") == (640.0, 50.0));
}
