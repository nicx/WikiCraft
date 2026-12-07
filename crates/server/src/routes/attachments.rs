use axum::Json;
use axum::body::Body;
use axum::extract::{Multipart, Path, Query, State};
use axum::http::{StatusCode, header};
use axum::response::{IntoResponse, Response};
use bytes::Bytes;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::app::{AppState, new_id};
use crate::auth::{CurrentUser, MaybeUser};
use crate::authz::{Need, Perm, Principal, require_page};
use crate::error::{ApiError, ApiResult};

#[derive(Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct AttachmentRow {
    pub id: Uuid,
    pub page_id: Uuid,
    pub filename: String,
    pub media_type: String,
    pub size: i64,
    pub version: i32,
    pub created_by_name: Option<String>,
    pub created_at: chrono::DateTime<chrono::Utc>,
    pub updated_at: chrono::DateTime<chrono::Utc>,
    pub labels: Vec<String>,
}

const SELECT: &str = "SELECT a.id, a.page_id, a.filename, a.media_type, a.size, a.version, u.name AS created_by_name, a.created_at, a.updated_at,
        COALESCE((SELECT array_agg(l.name ORDER BY l.name) FROM attachment_labels l WHERE l.attachment_id = a.id), '{}') AS labels
    FROM attachments a LEFT JOIN users u ON u.id = a.created_by";

#[derive(serde::Deserialize)]
pub struct LabelsBody {
    labels: Vec<String>,
}

/// `PUT /attachments/{id}/labels {labels}` — replaces a file's labels (people who may edit its
/// page; at most 20, normalised like page labels).
pub async fn put_labels(
    State(state): State<AppState>,
    CurrentUser(user): CurrentUser,
    Path(id): Path<Uuid>,
    Json(req): Json<LabelsBody>,
) -> ApiResult<Json<Vec<String>>> {
    let page_id = page_of(&state, id).await?;
    let p = Principal::load(&state, Some(user)).await?;
    require_page(&state, &p, page_id, Need::Edit).await?;
    let mut labels: Vec<String> = req.labels.iter().filter_map(|l| crate::routes::pages::normalize_label(l)).collect();
    labels.sort();
    labels.dedup();
    if labels.len() > 20 {
        return Err(ApiError::bad("at most 20 labels per file"));
    }
    let mut tx = state.db.begin().await?;
    sqlx::query("DELETE FROM attachment_labels WHERE attachment_id = $1").bind(id).execute(&mut *tx).await?;
    sqlx::query("INSERT INTO attachment_labels (attachment_id, name) SELECT $1, unnest($2::text[]) ON CONFLICT DO NOTHING")
        .bind(id)
        .bind(&labels)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(Json(labels))
}

#[derive(Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct LabelledFile {
    id: Uuid,
    filename: String,
    media_type: String,
    size: i64,
    updated_at: chrono::DateTime<chrono::Utc>,
    page_id: Uuid,
    page_title: String,
    space_id: Uuid,
    space_key: String,
    space_name: String,
}

/// `GET /labels/{name}/attachments` — files with the label, on pages the caller can see.
pub async fn by_label(State(state): State<AppState>, MaybeUser(user): MaybeUser, Path(name): Path<String>) -> ApiResult<Json<Vec<LabelledFile>>> {
    let p = Principal::load(&state, user).await?;
    let ws = crate::routes::spaces::workspace_of(&state, &p).await?;
    let rows = sqlx::query_as::<_, LabelledFile>(
        "SELECT a.id, a.filename, a.media_type, a.size, a.updated_at, p.id AS page_id, p.title AS page_title, p.space_id, s.key AS space_key, s.name AS space_name
           FROM attachment_labels l JOIN attachments a ON a.id = l.attachment_id JOIN pages p ON p.id = a.page_id JOIN spaces s ON s.id = p.space_id
          WHERE l.name = $1 AND a.workspace_id = $2 AND a.deleted_at IS NULL AND p.deleted_at IS NULL AND s.archived_at IS NULL
          ORDER BY lower(a.filename) LIMIT 500",
    )
    .bind(name.to_lowercase())
    .bind(ws)
    .fetch_all(&state.db)
    .await?;
    let spaces = crate::routes::search::visible_spaces(&state, &p).await?;
    let pairs: Vec<(Uuid, Uuid)> = rows.iter().map(|r| (r.page_id, r.space_id)).collect();
    let visible = crate::routes::search::filter_visible(&state, &p, &spaces, &pairs).await?;
    Ok(Json(rows.into_iter().filter(|r| visible.contains(&r.page_id)).collect()))
}

pub async fn list(State(state): State<AppState>, MaybeUser(user): MaybeUser, Path(page_id): Path<Uuid>) -> ApiResult<Json<Vec<AttachmentRow>>> {
    let p = Principal::load(&state, user).await?;
    require_page(&state, &p, page_id, Need::View).await?;
    Ok(Json(
        sqlx::query_as::<_, AttachmentRow>(sqlx::AssertSqlSafe(format!("{SELECT} WHERE a.page_id = $1 AND a.deleted_at IS NULL ORDER BY lower(a.filename)")))
            .bind(page_id)
            .fetch_all(&state.db)
            .await?,
    ))
}

/// Upload rules an admin set (Administration → Overview → Attachments).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UploadPolicy {
    /// largest file in MB (never above the server's `WIKICRAFT_MAX_UPLOAD_MB`)
    pub max_file_mb: u64,
    /// file extensions that can't be uploaded
    pub blocked_types: Vec<String>,
    /// when not empty, only these extensions can be uploaded
    pub allowed_types: Vec<String>,
    /// attachment storage per space in MB, all versions counted (0 = no limit)
    pub space_quota_mb: u64,
    /// attachment storage of the whole wiki in MB (0 = no limit)
    pub workspace_quota_mb: u64,
}

const MB: u64 = 1024 * 1024;

pub async fn upload_policy(state: &AppState, ws: Uuid) -> ApiResult<UploadPolicy> {
    let s: Option<serde_json::Value> = sqlx::query_scalar("SELECT settings FROM workspaces WHERE id = $1").bind(ws).fetch_optional(&state.db).await?;
    let s = s.unwrap_or_default();
    let cap = state.config.max_upload_mb;
    let list = |k: &str| -> Vec<String> {
        s.get(k).and_then(|v| v.as_array()).map(|a| a.iter().filter_map(|x| x.as_str().map(String::from)).collect()).unwrap_or_default()
    };
    Ok(UploadPolicy {
        max_file_mb: s.get("attachmentMaxMb").and_then(|v| v.as_u64()).filter(|m| *m > 0).map(|m| m.min(cap)).unwrap_or(cap),
        blocked_types: list("attachmentBlockedTypes"),
        allowed_types: list("attachmentAllowedTypes"),
        space_quota_mb: s.get("spaceQuotaMb").and_then(|v| v.as_u64()).unwrap_or(0),
        workspace_quota_mb: s.get("workspaceQuotaMb").and_then(|v| v.as_u64()).unwrap_or(0),
    })
}

/// A file name's extension, lower case without the dot ("" for none).
pub fn extension(filename: &str) -> String {
    filename.rsplit_once('.').map(|(stem, ext)| if stem.is_empty() { "" } else { ext }).unwrap_or("").to_lowercase()
}

/// Normalises a list of file types an admin typed (`.EXE, pdf` → `exe`, `pdf`).
pub fn clean_types(v: &serde_json::Value) -> Result<Vec<String>, String> {
    let raw: Vec<String> = match v {
        serde_json::Value::String(s) => s.split([',', ' ', ';']).map(String::from).collect(),
        serde_json::Value::Array(a) => a.iter().map(|x| x.as_str().map(String::from).ok_or("file types must be text")).collect::<Result<_, _>>()?,
        serde_json::Value::Null => vec![],
        _ => return Err("file types must be a list like [\"exe\", \"bat\"]".into()),
    };
    let mut out: Vec<String> = Vec::new();
    for t in raw {
        let t = t.trim().trim_start_matches('*').trim_start_matches('.').to_lowercase();
        if t.is_empty() {
            continue;
        }
        if t.len() > 16 || !t.chars().all(|c| c.is_ascii_alphanumeric()) {
            return Err(format!("\"{t}\" isn't a file extension"));
        }
        if !out.contains(&t) {
            out.push(t);
        }
    }
    if out.len() > 200 {
        return Err("at most 200 file types".into());
    }
    Ok(out)
}

/// Attachment storage of a space (or, with `None`, the whole workspace), all versions counted.
pub async fn storage_used(state: &AppState, ws: Uuid, space: Option<Uuid>) -> ApiResult<u64> {
    let used: i64 = sqlx::query_scalar(
        "SELECT COALESCE(sum(av.size), 0)::bigint FROM attachment_versions av JOIN attachments a ON a.id = av.attachment_id JOIN pages p ON p.id = a.page_id
         WHERE a.workspace_id = $1 AND a.deleted_at IS NULL AND ($2::uuid IS NULL OR p.space_id = $2)",
    )
    .bind(ws)
    .bind(space)
    .fetch_one(&state.db)
    .await?;
    Ok(used.max(0) as u64)
}

/// Whether a file may be uploaded to a page of `space`: size, type and storage limits.
pub async fn check_upload(state: &AppState, ws: Uuid, space: Uuid, filename: &str, size: u64) -> ApiResult<()> {
    let p = upload_policy(state, ws).await?;
    if size > p.max_file_mb * MB {
        return Err(ApiError::bad_t("{name} is larger than {max} MB, the largest file this wiki takes", &[("name", &filename), ("max", &p.max_file_mb)]));
    }
    let ext = extension(filename);
    if !p.allowed_types.is_empty() && !p.allowed_types.contains(&ext) {
        return Err(ApiError::bad_t(
            "{name}: only these file types can be uploaded here: {types}",
            &[("name", &filename), ("types", &p.allowed_types.join(", "))],
        ));
    }
    if p.blocked_types.contains(&ext) {
        return Err(ApiError::bad_t("{name}: .{ext} files can't be uploaded here", &[("name", &filename), ("ext", &ext)]));
    }
    let mb = |b: u64| b.div_ceil(MB);
    if p.space_quota_mb > 0 {
        let used = storage_used(state, ws, Some(space)).await?;
        if used + size > p.space_quota_mb * MB {
            return Err(ApiError::bad_t(
                "this space is full: its attachments take {used} of {quota} MB. Delete attachments or ask an admin for more room",
                &[("used", &mb(used)), ("quota", &p.space_quota_mb)],
            ));
        }
    }
    if p.workspace_quota_mb > 0 {
        let used = storage_used(state, ws, None).await?;
        if used + size > p.workspace_quota_mb * MB {
            return Err(ApiError::bad_t(
                "the wiki is full: attachments take {used} of {quota} MB. Delete attachments or ask an admin for more room",
                &[("used", &mb(used)), ("quota", &p.workspace_quota_mb)],
            ));
        }
    }
    Ok(())
}

/// Sanitizes a client-supplied file name (no paths, control chars or leading dots).
pub fn clean_filename(name: &str) -> String {
    let base = name.rsplit(['/', '\\']).next().unwrap_or(name);
    let s: String = base.chars().filter(|c| !c.is_control() && !matches!(c, '"' | '<' | '>' | '|' | '*' | '?' | ':')).collect();
    let s = s.trim().trim_start_matches('.').to_string();
    if s.is_empty() { "file".into() } else { s.chars().take(200).collect() }
}

pub fn guess_media_type(filename: &str, data: &[u8]) -> String {
    // sniff a few common types, fall back to the extension
    let sniff = if data.starts_with(b"\x89PNG") {
        Some("image/png")
    } else if data.starts_with(b"\xFF\xD8\xFF") {
        Some("image/jpeg")
    } else if data.starts_with(b"GIF8") {
        Some("image/gif")
    } else if data.starts_with(b"%PDF") {
        Some("application/pdf")
    } else if data.len() > 12 && &data[0..4] == b"RIFF" && &data[8..12] == b"WEBP" {
        Some("image/webp")
    } else {
        None
    };
    sniff.map(String::from).unwrap_or_else(|| mime_guess::from_path(filename).first_or_octet_stream().essence_str().to_string())
}

/// Stores a file as a new attachment, or as a new version if the page already has one with that name.
pub async fn store_attachment(
    state: &AppState,
    workspace: Uuid,
    page_id: Uuid,
    user: Option<Uuid>,
    filename: &str,
    data: Bytes,
    created_at: Option<chrono::DateTime<chrono::Utc>>,
    source_ref: Option<&str>,
) -> ApiResult<Uuid> {
    let filename = clean_filename(filename);
    let media_type = guess_media_type(&filename, &data);
    let size = data.len() as i64;
    let mut tx = state.db.begin().await?;
    let key = state.blobs.put(&mut *tx, data).await?;
    let existing: Option<(Uuid, i32)> =
        sqlx::query_as("SELECT id, version FROM attachments WHERE page_id = $1 AND filename = $2 AND deleted_at IS NULL FOR UPDATE")
            .bind(page_id)
            .bind(&filename)
            .fetch_optional(&mut *tx)
            .await?;
    let (id, version) = match existing {
        Some((id, v)) => {
            sqlx::query("UPDATE attachments SET blob_key = $2, size = $3, media_type = $4, version = $5, text_content = NULL, updated_at = COALESCE($6, now()) WHERE id = $1")
                .bind(id)
                .bind(&key)
                .bind(size)
                .bind(&media_type)
                .bind(v + 1)
                .bind(created_at)
                .execute(&mut *tx)
                .await?;
            (id, v + 1)
        }
        None => {
            let id = new_id();
            sqlx::query("INSERT INTO attachments (id, workspace_id, page_id, filename, media_type, size, blob_key, created_by, created_at, updated_at, source_ref) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, COALESCE($9, now()), COALESCE($9, now()), $10)")
                .bind(id)
                .bind(workspace)
                .bind(page_id)
                .bind(&filename)
                .bind(&media_type)
                .bind(size)
                .bind(&key)
                .bind(user)
                .bind(created_at)
                .bind(source_ref)
                .execute(&mut *tx)
                .await?;
            (id, 1)
        }
    };
    sqlx::query("INSERT INTO attachment_versions (id, attachment_id, version, blob_key, size, media_type, created_by, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, COALESCE($8, now()))")
        .bind(new_id())
        .bind(id)
        .bind(version)
        .bind(&key)
        .bind(size)
        .bind(&media_type)
        .bind(user)
        .bind(created_at)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    state.search.enqueue(page_id);
    crate::extract::spawn(state, id);
    Ok(id)
}

pub async fn upload(
    State(state): State<AppState>,
    CurrentUser(user): CurrentUser,
    Path(page_id): Path<Uuid>,
    mut mp: Multipart,
) -> ApiResult<(StatusCode, Json<Vec<AttachmentRow>>)> {
    let p = Principal::load(&state, Some(user.clone())).await?;
    let (access, space) = require_page(&state, &p, page_id, Need::Edit).await?;
    access.require(Perm::AddAttachments)?;
    let mut ids = Vec::new();
    while let Some(field) = mp.next_field().await.map_err(|e| ApiError::bad(format!("multipart: {e}")))? {
        let Some(name) = field.file_name().map(String::from) else { continue };
        let data = field.bytes().await.map_err(|e| ApiError::bad_t("upload failed: {error}", &[("error", &e)]))?;
        check_upload(&state, user.workspace_id, space, &clean_filename(&name), data.len() as u64).await?;
        if let Some(sig) = crate::antivirus::screen(&state, &data).await? {
            crate::audit::log(
                &state,
                user.workspace_id,
                Some(user.id),
                "upload.infected",
                Some("page"),
                Some(page_id),
                serde_json::json!({"file": clean_filename(&name), "signature": sig}),
            )
            .await;
            return Err(ApiError::bad_t(
                "{name}: the virus scanner found {signature}; the file was refused",
                &[("name", &clean_filename(&name)), ("signature", &sig)],
            ));
        }
        ids.push(store_attachment(&state, user.workspace_id, page_id, Some(user.id), &name, data, None, None).await?);
    }
    if ids.is_empty() {
        return Err(ApiError::bad("no file in request"));
    }
    let rows = sqlx::query_as::<_, AttachmentRow>(sqlx::AssertSqlSafe(format!("{SELECT} WHERE a.id = ANY($1)"))).bind(&ids).fetch_all(&state.db).await?;
    crate::webhooks::emit_page(
        &state,
        "attachment.created",
        page_id,
        Some(user.id),
        serde_json::json!({"attachments": serde_json::to_value(&rows).unwrap_or_default()}),
    )
    .await;
    Ok((StatusCode::CREATED, Json(rows)))
}

/// `POST /pages/{id}/comment-images` (multipart `file`): an image for a comment, by anyone who
/// may comment. PNG, JPEG, GIF or WebP (by content), under the workspace's upload rules; stored as
/// a page attachment with a name of its own (never a new version of another file).
pub async fn upload_comment_image(
    State(state): State<AppState>,
    CurrentUser(user): CurrentUser,
    Path(page_id): Path<Uuid>,
    mut mp: Multipart,
) -> ApiResult<(StatusCode, Json<serde_json::Value>)> {
    let p = Principal::load(&state, Some(user.clone())).await?;
    let (_, space) = require_page(&state, &p, page_id, Need::Comment).await?;
    let field = mp.next_field().await.map_err(|e| ApiError::bad(format!("multipart: {e}")))?.ok_or_else(|| ApiError::bad("no file in request"))?;
    let data = field.bytes().await.map_err(|e| ApiError::bad_t("upload failed: {error}", &[("error", &e)]))?;
    let ext = match data.as_ref() {
        [0x89, b'P', b'N', b'G', ..] => "png",
        [0xFF, 0xD8, 0xFF, ..] => "jpg",
        [b'G', b'I', b'F', b'8', ..] => "gif",
        d if d.len() > 12 && &d[0..4] == b"RIFF" && &d[8..12] == b"WEBP" => "webp",
        _ => return Err(ApiError::bad("comments take PNG, JPEG, GIF or WebP images")),
    };
    let name = format!("comment-image-{}.{ext}", &new_id().simple().to_string()[..12]);
    check_upload(&state, user.workspace_id, space, &name, data.len() as u64).await?;
    if let Some(sig) = crate::antivirus::screen(&state, &data).await? {
        crate::audit::log(
            &state,
            user.workspace_id,
            Some(user.id),
            "upload.infected",
            Some("page"),
            Some(page_id),
            serde_json::json!({"file": name, "signature": sig}),
        )
        .await;
        return Err(ApiError::bad_t("the virus scanner found {signature}; the image was refused", &[("signature", &sig)]));
    }
    let id = store_attachment(&state, user.workspace_id, page_id, Some(user.id), &name, data, None, None).await?;
    Ok((StatusCode::CREATED, Json(serde_json::json!({ "id": id, "filename": name, "url": format!("/api/attachments/{id}/content") }))))
}

#[derive(Deserialize)]
pub struct ContentQuery {
    /// an image scaled down to this width (one of [`crate::renditions::WIDTHS`]); the original
    /// when it isn't wider or isn't a JPEG, PNG or WebP
    w: Option<u32>,
}

pub async fn download(
    State(state): State<AppState>,
    MaybeUser(user): MaybeUser,
    Path(id): Path<Uuid>,
    Query(q): Query<ContentQuery>,
    req_headers: axum::http::HeaderMap,
) -> ApiResult<Response> {
    let row: Option<(Uuid, String, String, Option<String>, i64)> =
        sqlx::query_as("SELECT page_id, filename, media_type, blob_key, size FROM attachments WHERE id = $1 AND deleted_at IS NULL")
            .bind(id)
            .fetch_optional(&state.db)
            .await?;
    let (page_id, filename, media_type, key, size) = row.ok_or(ApiError::NotFound("attachment"))?;
    let p = Principal::load(&state, user).await?;
    require_page(&state, &p, page_id, Need::View).await?;
    if let (Some(w), Some(k)) = (q.w, key.as_deref()) {
        match crate::renditions::get(&state, k, &media_type, w).await {
            Ok(Some((bytes, mime))) => {
                return Ok((
                    [
                        (header::CONTENT_TYPE, mime.to_string()),
                        (header::CONTENT_DISPOSITION, format!("inline; filename*=UTF-8''{}", urlencode(&filename))),
                        (header::CACHE_CONTROL, "private, max-age=3600".into()),
                        (header::CONTENT_SECURITY_POLICY, "default-src 'none'; sandbox".into()),
                    ],
                    bytes,
                )
                    .into_response());
            }
            Ok(None) => {}
            Err(e) => tracing::warn!(%id, "image rendition failed: {e:#}"),
        }
    }
    serve(&state, filename, media_type, key, size, req_headers.get(header::RANGE).and_then(|v| v.to_str().ok())).await
}

/// A single `Range: bytes=…` request against a file of `size` bytes: `Some(Ok((start, end)))`
/// (inclusive), `Some(Err(()))` when it can't be satisfied, `None` to send the whole file
/// (no range, several ranges, or one we don't understand).
pub fn byte_range(header: Option<&str>, size: u64) -> Option<Result<(u64, u64), ()>> {
    let spec = header?.trim().strip_prefix("bytes=")?;
    if spec.contains(',') {
        return None;
    }
    let (a, b) = spec.split_once('-')?;
    let (a, b) = (a.trim(), b.trim());
    let range = match (a.is_empty(), b.is_empty()) {
        // the last n bytes
        (true, false) => {
            let n: u64 = b.parse().ok()?;
            if n == 0 || size == 0 {
                return Some(Err(()));
            }
            (size.saturating_sub(n), size - 1)
        }
        (false, _) => {
            let start: u64 = a.parse().ok()?;
            let end: u64 = if b.is_empty() { size.saturating_sub(1) } else { b.parse::<u64>().ok()?.min(size.saturating_sub(1)) };
            if start >= size || end < start {
                return Some(Err(()));
            }
            (start, end)
        }
        (true, true) => return None,
    };
    Some(Ok(range))
}

/// Streams an attachment whose access was already checked (also used by public share links);
/// honours a single byte range (video and audio players seek with them).
pub async fn serve(state: &AppState, filename: String, media_type: String, key: Option<String>, size: i64, range: Option<&str>) -> ApiResult<Response> {
    let key = key.ok_or(ApiError::NotFound("attachment content"))?;
    // only render a safe allowlist inline; everything else (incl. HTML and SVG) downloads
    let inline = matches!(
        media_type.as_str(),
        "image/png"
            | "image/jpeg"
            | "image/gif"
            | "image/webp"
            | "application/pdf"
            | "video/mp4"
            | "video/webm"
            | "video/quicktime"
            | "audio/mpeg"
            | "audio/mp4"
            | "audio/ogg"
            | "audio/wav"
            | "audio/webm"
            | "audio/flac"
            | "text/plain"
    );
    let disposition = format!("{}; filename*=UTF-8''{}", if inline { "inline" } else { "attachment" }, urlencode(&filename));
    let size = size.max(0) as u64;
    let headers = |len: u64| {
        [
            (header::CONTENT_TYPE, if inline { media_type.clone() } else { "application/octet-stream".into() }),
            (header::CONTENT_DISPOSITION, disposition.clone()),
            (header::CONTENT_LENGTH, len.to_string()),
            (header::CACHE_CONTROL, "private, max-age=3600".into()),
            (header::CONTENT_SECURITY_POLICY, "default-src 'none'; sandbox".into()),
            (header::ACCEPT_RANGES, "bytes".into()),
        ]
    };
    match byte_range(range, size) {
        Some(Ok((start, end))) => {
            let stream = state.blobs.stream_range(&key, start, end).await.map_err(ApiError::Internal)?;
            let mut resp = (StatusCode::PARTIAL_CONTENT, headers(end - start + 1), Body::from_stream(stream)).into_response();
            resp.headers_mut().insert(header::CONTENT_RANGE, format!("bytes {start}-{end}/{size}").parse().expect("header"));
            Ok(resp)
        }
        Some(Err(())) => Ok((StatusCode::RANGE_NOT_SATISFIABLE, [(header::CONTENT_RANGE, format!("bytes */{size}"))]).into_response()),
        None => {
            let stream = state.blobs.stream(&key).await.map_err(ApiError::Internal)?;
            Ok((headers(size), Body::from_stream(stream)).into_response())
        }
    }
}

fn urlencode(s: &str) -> String {
    s.bytes().map(|b| if b.is_ascii_alphanumeric() || b"-_.~".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") }).collect()
}

pub async fn delete(State(state): State<AppState>, CurrentUser(user): CurrentUser, Path(id): Path<Uuid>) -> ApiResult<StatusCode> {
    let (page_id, created_by): (Uuid, Option<Uuid>) = sqlx::query_as("SELECT page_id, created_by FROM attachments WHERE id = $1 AND deleted_at IS NULL")
        .bind(id)
        .fetch_optional(&state.db)
        .await?
        .ok_or(ApiError::NotFound("attachment"))?;
    let me = user.id;
    let p = Principal::load(&state, Some(user)).await?;
    let (access, _) = require_page(&state, &p, page_id, Need::Edit).await?;
    if !access.may_delete(Perm::DeleteAttachments, created_by == Some(me)) {
        return Err(ApiError::Forbidden);
    }
    sqlx::query("UPDATE attachments SET deleted_at = now() WHERE id = $1").bind(id).execute(&state.db).await?;
    state.search.enqueue(page_id);
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub struct VersionRow {
    version: i32,
    size: i64,
    media_type: String,
    created_by_name: Option<String>,
    created_at: chrono::DateTime<chrono::Utc>,
}

async fn page_of(state: &AppState, id: Uuid) -> ApiResult<Uuid> {
    sqlx::query_scalar("SELECT page_id FROM attachments WHERE id = $1 AND deleted_at IS NULL")
        .bind(id)
        .fetch_optional(&state.db)
        .await?
        .ok_or(ApiError::NotFound("attachment"))
}

/// `GET /attachments/{id}/versions` — every uploaded version, newest first.
pub async fn versions(State(state): State<AppState>, MaybeUser(user): MaybeUser, Path(id): Path<Uuid>) -> ApiResult<Json<Vec<VersionRow>>> {
    let page_id = page_of(&state, id).await?;
    let p = Principal::load(&state, user).await?;
    require_page(&state, &p, page_id, Need::View).await?;
    Ok(Json(
        sqlx::query_as::<_, VersionRow>(
            "SELECT v.version, v.size, v.media_type, u.name AS created_by_name, v.created_at FROM attachment_versions v
               LEFT JOIN users u ON u.id = v.created_by WHERE v.attachment_id = $1 ORDER BY v.version DESC",
        )
        .bind(id)
        .fetch_all(&state.db)
        .await?,
    ))
}

/// `GET /attachments/{id}/versions/{version}/content` — an earlier version of the file.
pub async fn download_version(
    State(state): State<AppState>,
    MaybeUser(user): MaybeUser,
    Path((id, version)): Path<(Uuid, i32)>,
    req_headers: axum::http::HeaderMap,
) -> ApiResult<Response> {
    let row: Option<(Uuid, String, String, Option<String>, i64)> = sqlx::query_as(
        "SELECT a.page_id, a.filename, v.media_type, v.blob_key, v.size FROM attachment_versions v JOIN attachments a ON a.id = v.attachment_id
          WHERE v.attachment_id = $1 AND v.version = $2 AND a.deleted_at IS NULL",
    )
    .bind(id)
    .bind(version)
    .fetch_optional(&state.db)
    .await?;
    let (page_id, filename, media_type, key, size) = row.ok_or(ApiError::NotFound("attachment version"))?;
    let p = Principal::load(&state, user).await?;
    require_page(&state, &p, page_id, Need::View).await?;
    serve(&state, filename, media_type, key, size, req_headers.get(header::RANGE).and_then(|v| v.to_str().ok())).await
}

/// `POST /attachments/{id}/versions/{version}/restore` — makes an earlier version current again
/// (as a new version, so nothing is lost).
pub async fn restore_version(
    State(state): State<AppState>,
    CurrentUser(user): CurrentUser,
    Path((id, version)): Path<(Uuid, i32)>,
) -> ApiResult<Json<serde_json::Value>> {
    let page_id = page_of(&state, id).await?;
    let p = Principal::load(&state, Some(user.clone())).await?;
    let (access, _) = require_page(&state, &p, page_id, Need::Edit).await?;
    access.require(Perm::AddAttachments)?;
    let mut tx = state.db.begin().await?;
    let current: i32 = sqlx::query_scalar("SELECT version FROM attachments WHERE id = $1 FOR UPDATE").bind(id).fetch_one(&mut *tx).await?;
    let old: Option<(Option<String>, i64, String)> =
        sqlx::query_as("SELECT blob_key, size, media_type FROM attachment_versions WHERE attachment_id = $1 AND version = $2")
            .bind(id)
            .bind(version)
            .fetch_optional(&mut *tx)
            .await?;
    let (key, size, media_type) = old.ok_or(ApiError::NotFound("attachment version"))?;
    if version == current {
        return Err(ApiError::bad("that is the current version"));
    }
    let next = current + 1;
    sqlx::query("UPDATE attachments SET blob_key = $2, size = $3, media_type = $4, version = $5, text_content = NULL, updated_at = now() WHERE id = $1")
        .bind(id)
        .bind(&key)
        .bind(size)
        .bind(&media_type)
        .bind(next)
        .execute(&mut *tx)
        .await?;
    sqlx::query("INSERT INTO attachment_versions (id, attachment_id, version, blob_key, size, media_type, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7)")
        .bind(new_id())
        .bind(id)
        .bind(next)
        .bind(&key)
        .bind(size)
        .bind(&media_type)
        .bind(user.id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    state.search.enqueue(page_id);
    crate::extract::spawn(&state, id);
    crate::audit::log(
        &state,
        user.workspace_id,
        Some(user.id),
        "attachment.restore_version",
        Some("page"),
        Some(page_id),
        serde_json::json!({"attachment": id, "from": version, "version": next}),
    )
    .await;
    Ok(Json(serde_json::json!({ "version": next })))
}

#[cfg(test)]
mod tests {
    use super::byte_range;

    #[test]
    fn byte_ranges() {
        assert_eq!(byte_range(Some("bytes=0-99"), 1000), Some(Ok((0, 99))));
        assert_eq!(byte_range(Some("bytes=500-"), 1000), Some(Ok((500, 999))));
        assert_eq!(byte_range(Some("bytes=-100"), 1000), Some(Ok((900, 999))));
        assert_eq!(byte_range(Some("bytes=-5000"), 1000), Some(Ok((0, 999))));
        assert_eq!(byte_range(Some("bytes=990-2000"), 1000), Some(Ok((990, 999))), "clamped to the end");
        assert_eq!(byte_range(Some("bytes=1000-"), 1000), Some(Err(())));
        assert_eq!(byte_range(Some("bytes=5-2"), 1000), Some(Err(())));
        assert_eq!(byte_range(Some("bytes=0-1,5-9"), 1000), None, "several ranges: the whole file");
        assert_eq!(byte_range(Some("items=0-5"), 1000), None);
        assert_eq!(byte_range(None, 1000), None);
    }
}
