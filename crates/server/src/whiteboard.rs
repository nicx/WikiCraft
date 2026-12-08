//! A board is one drawing in stored JSON. In the room each element and image reference is
//! a separate Yjs attribute of that drawing, so concurrent edits to different objects merge.
//! Replacing the drawing (e.g. version restore) creates a new Yjs node; pending edits to the
//! previous node cannot resurrect the scene.

use serde_json::{Value, json};
use uuid::Uuid;
use wikicraft_doc_model::{Node, blocks, node::nodes, ydoc};

const ELEMENT: &str = "element:";
const FILE: &str = "file:";

pub struct RevealedNote {
    pub id: Uuid,
    pub text: String,
    pub x: f64,
    pub y: f64,
    pub author: Option<String>,
    pub appearance: Option<Value>,
}

fn wrap_note(text: &str, chars_per_line: usize) -> String {
    let mut wrapped = Vec::new();
    for paragraph in text.lines() {
        let mut line = String::new();
        for word in paragraph.split_whitespace() {
            // Bound text needs an initial layout even on clients that join after reveal.
            if !line.is_empty() && line.chars().count() + word.chars().count() >= chars_per_line {
                wrapped.push(std::mem::take(&mut line));
            }
            if !line.is_empty() {
                line.push(' ');
            }
            for ch in word.chars() {
                if line.chars().count() == chars_per_line {
                    wrapped.push(std::mem::take(&mut line));
                }
                line.push(ch);
            }
        }
        wrapped.push(line);
    }
    wrapped.join("\n")
}

/// Keep only the native properties of a sticky's rectangle and its bound label. IDs, timestamps,
/// bindings, links and other objects from the author-only scene never pass through this boundary.
pub fn note_appearance(input: &Value) -> Value {
    fn options(output: &mut Value, input: &Value, key: &str, values: &[&str]) {
        if input[key].as_str().is_some_and(|s| values.contains(&s)) {
            output[key] = input[key].clone();
        }
    }
    let mut style = json!({"shape": {}, "label": {}});
    for part in ["shape", "label"] {
        let src = &input[part];
        let dst = &mut style[part];
        let number = |dst: &mut Value, key: &str, min: f64, max: f64| {
            if src[key].as_f64().is_some_and(|v| (min..=max).contains(&v)) {
                dst[key] = src[key].clone();
            }
        };
        for key in ["backgroundColor", "strokeColor"] {
            if src[key].as_str().is_some_and(|s| {
                s == "transparent" || (matches!(s.len(), 4 | 7 | 9) && s.starts_with('#') && s.as_bytes()[1..].iter().all(u8::is_ascii_hexdigit))
            }) {
                dst[key] = src[key].clone();
            }
        }
        for key in ["width", "height"] {
            number(dst, key, 0.0, 100_000.0);
        }
        number(dst, "angle", -7.0, 7.0);
        number(dst, "opacity", 0.0, 100.0);
        if part == "shape" {
            number(dst, "strokeWidth", 0.0, 100.0);
            number(dst, "roughness", 0.0, 10.0);
            options(dst, src, "strokeStyle", &["solid", "dashed", "dotted"]);
            options(dst, src, "fillStyle", &["solid", "hachure", "cross-hatch", "zigzag"]);
            if let Some(kind @ 1..=3) = src["roundness"]["type"].as_u64() {
                dst["roundness"] = json!({"type": kind});
            } else if src.get("roundness").is_some_and(Value::is_null) {
                dst["roundness"] = Value::Null;
            }
            if let Some(locked) = src["locked"].as_bool() {
                dst["locked"] = json!(locked);
            }
        } else {
            for key in ["x", "y"] {
                number(dst, key, -1_100_000.0, 1_100_000.0);
            }
            if let Some(font @ 1..=100) = src["fontFamily"].as_u64() {
                dst["fontFamily"] = json!(font);
            }
            number(dst, "fontSize", 1.0, 1000.0);
            number(dst, "lineHeight", 0.5, 5.0);
            options(dst, src, "textAlign", &["left", "center", "right"]);
            options(dst, src, "verticalAlign", &["top", "middle", "bottom"]);
            if let Some(text) = src["text"].as_str().filter(|s| s.len() <= 2_048 && !s.contains('\0')) {
                dst["text"] = json!(text);
            }
            if let Some(resize) = src["autoResize"].as_bool() {
                dst["autoResize"] = json!(resize);
            }
        }
    }
    style
}

fn note_element(id: &str, kind: &str, x: f64, y: f64, width: f64, height: f64, now: i64) -> Value {
    let random = || i32::from_le_bytes(Uuid::new_v4().as_bytes()[..4].try_into().expect("four bytes")) & i32::MAX;
    json!({
        "id": id, "type": kind, "x": x, "y": y, "width": width, "height": height, "angle": 0,
        "strokeColor": "#000000", "backgroundColor": "transparent", "fillStyle": "solid", "strokeWidth": 2,
        "strokeStyle": "solid", "roughness": 0, "opacity": 100, "groupIds": [], "frameId": null,
        "index": null, "roundness": null, "seed": random(), "version": 1, "versionNonce": random(),
        "isDeleted": false, "boundElements": null, "updated": now, "link": null, "locked": false
    })
}

fn valid_scene_index(index: &str) -> bool {
    let integer_len = match index.as_bytes().first().copied() {
        Some(head @ b'a'..=b'z') => usize::from(head - b'a') + 2,
        Some(head @ b'A'..=b'Z') => usize::from(b'Z' - head) + 2,
        _ => return false,
    };
    index.len() >= integer_len && index.bytes().all(|byte| byte.is_ascii_alphanumeric()) && (index.len() == integer_len || !index.ends_with('0'))
}

/// Build one incremental update without touching the live room. The exact bytes can be applied
/// again after a crash, even if somebody already moved or erased a revealed element.
pub fn insert_revealed_notes(doc: &yrs::Doc, notes: &[RevealedNote]) -> anyhow::Result<Vec<u8>> {
    use yrs::types::xml::{Xml, XmlFragment, XmlOut};
    use yrs::{ReadTxn, Transact};

    const WIDTH: f64 = 180.0;
    const FONT: f64 = 16.0;
    const LINE: f64 = 20.0;
    let content = snapshot(doc);
    let scene = content.content.first().and_then(|n| n.attr_str("scene")).and_then(|s| serde_json::from_str::<Value>(s).ok());
    let highest = scene
        .as_ref()
        .and_then(|s| s["elements"].as_array())
        .into_iter()
        .flatten()
        .filter_map(|e| e["index"].as_str().filter(|index| valid_scene_index(index)))
        .max()
        .unwrap_or("a0");
    // Extending a fractional index with base-62 digits gives valid keys above the
    // previous top layer. Keep each label above its rectangle and both above the template.
    let index = |order: usize| format!("{highest}V{order:03}V");
    let now = chrono::Utc::now().timestamp_millis();
    let frag = doc.get_or_insert_xml_fragment(ydoc::FIELD);
    let mut txn = doc.transact_mut();
    let before = txn.state_vector();
    let Some(XmlOut::Element(board)) = frag.get(&txn, 0) else { anyhow::bail!("whiteboard drawing missing") };
    for (i, note) in notes.iter().enumerate() {
        let id = note.id.to_string();
        let text_id = format!("{id}-text");
        let (x, y) = (note.x, note.y);
        let style = note.appearance.as_ref().filter(|s| s.is_object());
        let shape_style = style.and_then(|s| s["shape"].as_object());
        let label_style = style.and_then(|s| s["label"].as_object());
        let metric = |style: Option<&serde_json::Map<String, Value>>, key, default| style.and_then(|s| s.get(key)).and_then(Value::as_f64).unwrap_or(default);
        let width = metric(shape_style, "width", WIDTH);
        let font = metric(label_style, "fontSize", FONT);
        let line = metric(label_style, "lineHeight", LINE / FONT);
        let wrapped = wrap_note(&note.text, ((width - 16.0) / font * 1.7).max(1.0) as usize);
        let text_height = wrapped.lines().count() as f64 * font * line;
        let height = (text_height + 28.0).max(120.0);
        let mut rectangle = note_element(&id, "rectangle", x, y, width, height, now);
        rectangle["index"] = json!(index(i * 2));
        rectangle["backgroundColor"] = json!("#e7ae28");
        rectangle["strokeColor"] = json!("#201704");
        rectangle["boundElements"] = json!([{ "type": "text", "id": text_id }]);
        let mut label = note_element(&text_id, "text", x + 8.0, y + (height - text_height) / 2.0, (width - 16.0).max(1.0), text_height, now);
        label["index"] = json!(index(i * 2 + 1));
        label["text"] = json!(wrapped);
        label["originalText"] = json!(note.text);
        label["fontSize"] = json!(FONT);
        label["fontFamily"] = json!(2); // Excalidraw's Liberation Sans
        label["lineHeight"] = json!(1.25);
        label["textAlign"] = json!("center");
        label["verticalAlign"] = json!("middle");
        label["containerId"] = json!(id);
        label["autoResize"] = json!(true);
        if let Some(values) = shape_style {
            rectangle.as_object_mut().unwrap().extend(values.clone());
        }
        if let Some(values) = label_style {
            label.as_object_mut().unwrap().extend(values.clone());
        }
        if let Some(author) = &note.author {
            rectangle["customData"] = json!({"wikiStickyAuthor": author});
        }
        board.insert_attribute(&mut txn, format!("{ELEMENT}{id}"), rectangle.to_string());
        board.insert_attribute(&mut txn, format!("{ELEMENT}{text_id}"), label.to_string());
    }
    Ok(txn.encode_state_as_update_v1(&before))
}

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

/// Drops the deletion markers of erased elements (editors keep only `{id, type, version,
/// isDeleted}` for them). Run when a room loads, i.e. after every editor has left: their undo
/// history went with them, so nothing can bring the element back, and the removed attributes
/// are garbage-collected instead of growing the stored state with every shape ever drawn.
/// Returns the update when something was removed.
pub fn compact(doc: &yrs::Doc) -> Option<Vec<u8>> {
    use yrs::types::xml::{Xml, XmlFragment, XmlOut};
    use yrs::{Out, ReadTxn, Transact};

    let frag = doc.get_or_insert_xml_fragment(ydoc::FIELD);
    let mut txn = doc.transact_mut();
    let before = txn.state_vector();
    let Some(XmlOut::Element(board)) = frag.get(&txn, 0) else { return None };
    let erased: Vec<String> = board
        .attributes(&txn)
        .filter(|(key, value)| {
            key.starts_with(ELEMENT) && matches!(value, Out::Any(yrs::Any::String(s)) if serde_json::from_str::<Value>(s).is_ok_and(|v| v["isDeleted"] == true))
        })
        .map(|(key, _)| key.to_string())
        .collect();
    if erased.is_empty() {
        return None;
    }
    for key in &erased {
        board.remove_attribute(&mut txn, key);
    }
    Some(txn.encode_state_as_update_v1(&before))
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

#[cfg(test)]
mod tests {
    use super::*;
    use yrs::Transact;
    use yrs::types::xml::{Xml, XmlFragment, XmlOut};

    fn attribute_keys(doc: &yrs::Doc) -> Vec<String> {
        let frag = doc.get_or_insert_xml_fragment(ydoc::FIELD);
        let txn = doc.transact();
        let Some(XmlOut::Element(board)) = frag.get(&txn, 0) else { panic!("missing board") };
        let mut keys: Vec<String> = board.attributes(&txn).map(|(k, _)| k.to_string()).collect();
        keys.sort();
        keys
    }

    #[test]
    fn compact_drops_deletion_markers_only() {
        let scene = json!({"type": "excalidraw", "elements": [
            {"id": "kept", "type": "rectangle", "versionNonce": 1},
            {"id": "erased", "type": "ellipse", "versionNonce": 2, "isDeleted": true},
        ], "files": {}});
        let doc = ydoc::new_doc();
        write(&doc, &Node::doc(vec![Node::new(nodes::DRAWING).attr("scene", scene.to_string())]));
        assert_eq!(attribute_keys(&doc), ["element:erased", "element:kept"]);
        let before = snapshot(&doc);

        let peer = ydoc::new_doc();
        ydoc::apply_update(&peer, &ydoc::encode_state(&doc)).unwrap();
        let update = compact(&doc).expect("a marker was removed");
        assert_eq!(attribute_keys(&doc), ["element:kept"]);
        assert_eq!(snapshot(&doc), before);
        assert!(compact(&doc).is_none(), "nothing left to remove");

        // a client still holding the marker converges, and its old state doesn't bring it back
        ydoc::apply_update(&peer, &update).unwrap();
        assert_eq!(attribute_keys(&peer), ["element:kept"]);
        ydoc::apply_update(&doc, &ydoc::encode_state(&peer)).unwrap();
        assert_eq!(attribute_keys(&doc), ["element:kept"]);
    }
}
