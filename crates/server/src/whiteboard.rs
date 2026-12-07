//! A board is one drawing in stored JSON. In the room each element and image reference is
//! a separate Yjs attribute of that drawing, so concurrent edits to different objects merge.
//! Replacing the drawing (e.g. version restore) creates a new Yjs node; pending edits to the
//! previous node cannot resurrect the scene.

use serde_json::{Value, json};
use wikicraft_doc_model::{Node, blocks, node::nodes, ydoc};

const ELEMENT: &str = "element:";
const FILE: &str = "file:";

fn valid_element(id: &str, value: &Value) -> bool {
    !id.is_empty()
        && id.len() <= 100
        && id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
        && value["id"] == id
        && value["type"].is_string()
}

fn preview_stamp(elements: &[Value]) -> String {
    let mut keys: Vec<_> =
        elements.iter().map(|e| format!("{}:{}", e["id"].as_str().unwrap_or_default(), e["versionNonce"].as_i64().unwrap_or_default())).collect();
    keys.sort_unstable();
    keys.join(",")
}

fn valid_file(value: &Value) -> bool {
    value.as_str().is_some_and(|name| name.starts_with("whiteboard-image-") && name.len() <= 100 && !name.contains(['/', '\\']))
}

fn drawing(doc: &Node) -> Node {
    let mut node = Node::new(nodes::DRAWING);
    if let Some(id) = doc.content.first().and_then(|n| n.attr_str(blocks::ATTR)) {
        node = node.attr(blocks::ATTR, id);
    }
    node
}

pub fn write(doc: &yrs::Doc, pm: &Node) {
    let mut node = drawing(pm);
    let source = pm.content.first().filter(|n| n.kind == nodes::DRAWING);
    if let Some(scene) = source.and_then(|n| n.attr_str("scene")).and_then(|s| serde_json::from_str::<Value>(s).ok()) {
        let mut elements = Vec::new();
        for element in scene["elements"].as_array().into_iter().flatten() {
            if let Some(id) = element["id"].as_str().filter(|id| valid_element(id, element)) {
                node.attrs.insert(format!("{ELEMENT}{id}"), json!(element.to_string()));
                if element["isDeleted"] != true {
                    elements.push(element.clone());
                }
            }
        }
        for (id, name) in scene["files"].as_object().into_iter().flatten().filter(|(_, name)| valid_file(name)) {
            node.attrs.insert(format!("{FILE}{id}"), name.clone());
        }
        if let Some(preview) = source.and_then(|n| n.attr_str("preview")).and_then(wikicraft_doc_model::html::png_data_url) {
            node = node.attr("preview", preview).attr("previewStamp", preview_stamp(&elements));
        }
    }
    ydoc::write_pm(doc, &Node::doc(vec![node]));
}

pub fn snapshot(doc: &yrs::Doc) -> Node {
    let pm = ydoc::doc_to_pm(doc);
    let mut node = drawing(&pm);
    if let Some(shared) = pm.content.first().filter(|n| n.kind == nodes::DRAWING) {
        let mut elements = Vec::new();
        let mut files = serde_json::Map::new();
        for (key, raw) in &shared.attrs {
            if let Some(id) = key.strip_prefix(ELEMENT)
                && let Some(value) = raw.as_str().and_then(|s| serde_json::from_str::<Value>(s).ok()).filter(|v| valid_element(id, v))
                && value["isDeleted"] != true
            {
                elements.push(value);
            } else if let Some(id) = key.strip_prefix(FILE).filter(|_| valid_file(raw)) {
                files.insert(id.into(), raw.clone());
            }
        }
        elements.sort_by(|a, b| (a["index"].as_str(), a["id"].as_str()).cmp(&(b["index"].as_str(), b["id"].as_str())));
        let image_ids: std::collections::HashSet<_> = elements.iter().filter(|e| e["type"] == "image").filter_map(|e| e["fileId"].as_str()).collect();
        files.retain(|id, _| image_ids.contains(id.as_str()));
        if !elements.is_empty() {
            node = node.attr("scene", json!({"type": "excalidraw", "version": 2, "elements": elements, "files": files}).to_string());
            if let Some(preview) = shared.attr_str("preview").and_then(wikicraft_doc_model::html::png_data_url)
                && shared.attr_str("previewStamp").is_some_and(|s| s == preview_stamp(&elements))
            {
                node = node.attr("preview", preview);
            }
        }
    }
    Node::doc(vec![node])
}
