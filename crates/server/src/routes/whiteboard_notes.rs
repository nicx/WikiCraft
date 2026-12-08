use std::collections::{HashMap, HashSet};
use std::time::Duration;

use axum::Json;
use axum::extract::{Path, State};
use axum::http::header;
use axum::response::IntoResponse;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sqlx::types::Json as DbJson;
use uuid::Uuid;

use crate::app::AppState;
use crate::auth::CurrentUser;
use crate::authz::{Need, Principal, Role, require_page};
use crate::error::{ApiError, ApiResult};
use crate::whiteboard::RevealedNote;

const NOTE_LIMIT: i64 = 120;

#[derive(Deserialize, Serialize)]
struct Note {
    id: Uuid,
    text: String,
    x: f64,
    y: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    appearance: Option<Value>,
}

#[derive(sqlx::FromRow)]
struct Round {
    id: Uuid,
    started_by: Option<Uuid>,
    anonymous: bool,
    status: String,
}

impl Round {
    fn can_moderate(&self, author: Uuid, space_admin: bool) -> bool {
        self.started_by == Some(author) || space_admin
    }
}

#[derive(Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
struct Snapshot {
    id: Uuid,
    anonymous: bool,
    status: String,
    can_moderate: bool,
    notes: DbJson<Vec<Note>>,
    revealed_ids: Vec<Uuid>,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", rename_all_fields = "camelCase")]
pub enum Command {
    Start { anonymous: bool },
    Save { round_id: Uuid, note_id: Uuid, text: String, x: f64, y: f64, appearance: Option<Value> },
    Delete { round_id: Uuid, note_id: Uuid },
    Reveal { round_id: Uuid },
    Cancel { round_id: Uuid },
}

async fn require_editor(state: &AppState, user: crate::auth::User, page: Uuid) -> ApiResult<bool> {
    let principal = Principal::load(state, Some(user)).await?;
    let (access, _) = require_page(state, &principal, page, Need::Edit).await?;
    let kind: Option<String> = sqlx::query_scalar("SELECT kind FROM pages WHERE id = $1 AND deleted_at IS NULL").bind(page).fetch_optional(&state.db).await?;
    if kind.as_deref() != Some("whiteboard") {
        return Err(ApiError::bad("Private notes are only available on whiteboards"));
    }
    Ok(access.space_role == Some(Role::Admin))
}

async fn snapshot(state: &AppState, page: Uuid, author: Uuid, space_admin: bool) -> ApiResult<Option<Snapshot>> {
    Ok(sqlx::query_as(
        "SELECT r.id, r.anonymous, r.status, (COALESCE(r.started_by = $2, false) OR $3) AS can_moderate,
                COALESCE((SELECT jsonb_agg(jsonb_build_object('id', n.id, 'text', n.body, 'x', n.x, 'y', n.y, 'appearance', n.appearance) ORDER BY n.id)
                          FROM whiteboard_private_notes n WHERE n.round_id = r.id AND n.author_id = $2
                          AND r.status = 'open'), '[]'::jsonb) AS notes,
                CASE WHEN r.status = 'revealed' THEN r.revealed_ids ELSE ARRAY[]::uuid[] END AS revealed_ids
         FROM whiteboard_note_rounds r WHERE r.page_id = $1",
    )
    .bind(page)
    .bind(author)
    .bind(space_admin)
    .fetch_optional(&state.db)
    .await?)
}

pub async fn get(State(state): State<AppState>, CurrentUser(user): CurrentUser, Path(page): Path<Uuid>) -> ApiResult<impl IntoResponse> {
    let author = user.id;
    let space_admin = require_editor(&state, user, page).await?;
    Ok(([(header::CACHE_CONTROL, "no-store")], Json(snapshot(&state, page, author, space_admin).await?)))
}

pub async fn command(
    State(state): State<AppState>,
    CurrentUser(user): CurrentUser,
    Path(page): Path<Uuid>,
    Json(cmd): Json<Command>,
) -> ApiResult<impl IntoResponse> {
    let author = user.id;
    let space_admin = require_editor(&state, user, page).await?;
    match cmd {
        Command::Start { anonymous } => {
            let mut tx = state.db.begin().await?;
            sqlx::query("DELETE FROM whiteboard_note_rounds WHERE page_id = $1 AND status = 'revealed'").bind(page).execute(&mut *tx).await?;
            let row = sqlx::query("INSERT INTO whiteboard_note_rounds (page_id, id, started_by, anonymous) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING")
                .bind(page)
                .bind(Uuid::new_v4())
                .bind(author)
                .bind(anonymous)
                .execute(&mut *tx)
                .await?;
            if row.rows_affected() == 0 {
                return Err(ApiError::conflict_t("A private note round is already in progress", &[]));
            }
            tx.commit().await?;
            state.rooms.notify_private_notes_changed(&state, page);
        }
        Command::Save { round_id, note_id, text, x, y, appearance } => {
            edit(&state, page, author, round_id, note_id, Some(Note { id: note_id, text, x, y, appearance })).await?
        }
        Command::Delete { round_id, note_id } => edit(&state, page, author, round_id, note_id, None).await?,
        Command::Reveal { round_id } => reveal(&state, page, author, space_admin, round_id).await?,
        Command::Cancel { round_id } => {
            let mut tx = state.db.begin().await?;
            let round = lock_round(&mut tx, page, round_id).await?;
            if !round.can_moderate(author, space_admin) {
                return Err(ApiError::Forbidden);
            }
            require_open(&round)?;
            sqlx::query("DELETE FROM whiteboard_note_rounds WHERE id = $1").bind(round.id).execute(&mut *tx).await?;
            tx.commit().await?;
            state.rooms.notify_private_notes_changed(&state, page);
        }
    }
    Ok(([(header::CACHE_CONTROL, "no-store")], Json(snapshot(&state, page, author, space_admin).await?)))
}

fn closed() -> ApiError {
    ApiError::conflict_t("This private note round is closed", &[])
}

async fn lock_round(tx: &mut sqlx::Transaction<'_, sqlx::Postgres>, page: Uuid, round: Uuid) -> ApiResult<Round> {
    sqlx::query_as("SELECT id, started_by, anonymous, status FROM whiteboard_note_rounds WHERE page_id = $1 AND id = $2 FOR UPDATE")
        .bind(page)
        .bind(round)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or_else(closed)
}

fn require_open(round: &Round) -> ApiResult<()> {
    if round.status != "open" { Err(closed()) } else { Ok(()) }
}

async fn edit(state: &AppState, page: Uuid, author: Uuid, round: Uuid, note: Uuid, draft: Option<Note>) -> ApiResult<()> {
    let mut tx = state.db.begin().await?;
    require_open(&lock_round(&mut tx, page, round).await?)?;
    if let Some(Note { text, x, y, appearance, .. }) = draft {
        let text = text.trim();
        if text.is_empty() || text.chars().count() > 280 || text.contains('\0') {
            return Err(ApiError::bad("A private note must contain 1 to 280 characters"));
        }
        if !(-1_000_000.0..=1_000_000.0).contains(&x) || !(-1_000_000.0..=1_000_000.0).contains(&y) {
            return Err(ApiError::bad("Private note position is outside the supported canvas"));
        }
        let existing: Option<Uuid> = sqlx::query_scalar("SELECT author_id FROM whiteboard_private_notes WHERE round_id = $1 AND id = $2")
            .bind(round)
            .bind(note)
            .fetch_optional(&mut *tx)
            .await?;
        if existing.is_some_and(|id| id != author) {
            return Err(ApiError::Forbidden);
        }
        if existing.is_none() {
            let count: i64 = sqlx::query_scalar("SELECT count(*) FROM whiteboard_private_notes WHERE round_id = $1").bind(round).fetch_one(&mut *tx).await?;
            if count >= NOTE_LIMIT {
                return Err(ApiError::bad("This round has reached its private note limit"));
            }
        }
        sqlx::query(
            "INSERT INTO whiteboard_private_notes (round_id, id, author_id, body, x, y, appearance) VALUES ($1, $2, $3, $4, $5, $6, $7)
             ON CONFLICT (round_id, id) DO UPDATE SET body = EXCLUDED.body, x = EXCLUDED.x, y = EXCLUDED.y, appearance = EXCLUDED.appearance",
        )
        .bind(round)
        .bind(note)
        .bind(author)
        .bind(text)
        .bind(x)
        .bind(y)
        .bind(appearance.as_ref().map(crate::whiteboard::note_appearance))
        .execute(&mut *tx)
        .await?;
    } else {
        sqlx::query("DELETE FROM whiteboard_private_notes WHERE round_id = $1 AND id = $2 AND author_id = $3")
            .bind(round)
            .bind(note)
            .bind(author)
            .execute(&mut *tx)
            .await?;
    }
    sqlx::query("UPDATE whiteboard_note_rounds SET touched_at = now() WHERE id = $1").bind(round).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(())
}

async fn reveal(state: &AppState, page: Uuid, author: Uuid, space_admin: bool, id: Uuid) -> ApiResult<()> {
    let room = state.rooms.get_or_load(state, page).await?;
    let mut tx = state.db.begin().await?;
    let round = lock_round(&mut tx, page, id).await?;
    if !round.can_moderate(author, space_admin) {
        return Err(ApiError::Forbidden);
    }
    let started_reveal = round.status == "open";
    if started_reveal {
        let drafts: Vec<(String, Uuid, String, f64, f64, Option<Value>)> = sqlx::query_as(
            "SELECT n.body, n.author_id, u.name, n.x, n.y, n.appearance FROM whiteboard_private_notes n JOIN users u ON u.id = n.author_id WHERE n.round_id = $1",
        )
        .bind(round.id)
        .fetch_all(&mut *tx)
        .await?;
        if drafts.is_empty() {
            return Err(ApiError::conflict_t("There are no private notes to reveal", &[]));
        }
        let mut notes: Vec<_> = drafts
            .into_iter()
            .map(|(body, author_id, name, x, y, appearance)| {
                (
                    author_id,
                    RevealedNote { id: Uuid::new_v4(), x, y, text: body, author: (!round.anonymous).then(|| name.chars().take(100).collect()), appearance },
                )
            })
            .collect();
        notes.sort_unstable_by_key(|(_, note)| note.id); // Independent of author, draft id, or writing order.
        let notes = separate_coincident_notes(notes);
        let ids: Vec<_> = notes.iter().map(|n| n.id).collect();
        let update = room.prepare_note_reveal(&notes).map_err(ApiError::Internal)?;
        sqlx::query("UPDATE whiteboard_note_rounds SET status = 'revealing', revealed_by = $2, reveal_update = $3, revealed_ids = $4 WHERE id = $1")
            .bind(round.id)
            .bind(author)
            .bind(update)
            .bind(ids)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM whiteboard_private_notes WHERE round_id = $1").bind(round.id).execute(&mut *tx).await?;
    }
    tx.commit().await?;
    if started_reveal {
        state.rooms.notify_private_notes_changed(state, page);
    }
    finish_reveal(state, page, id).await
}

fn separate_coincident_notes(notes: Vec<(Uuid, RevealedNote)>) -> Vec<RevealedNote> {
    let coordinate = |value: f64| if value == 0.0 { 0 } else { value.to_bits() };
    let position = |x, y| (coordinate(x), coordinate(y));
    let mut occupied: HashSet<_> = notes.iter().map(|(_, note)| position(note.x, note.y)).collect();
    let mut groups: HashMap<_, HashMap<Uuid, (f64, f64)>> = HashMap::new();
    notes
        .into_iter()
        .map(|(author, mut note)| {
            let authors = groups.entry(position(note.x, note.y)).or_default();
            let first = authors.is_empty();
            let (dx, dy) = *authors.entry(author).or_insert_with(|| {
                if first {
                    return (0.0, 0.0);
                }
                // Try nearby grid points towards the centre of the supported canvas, avoiding
                // other notes' original positions as well as offsets already assigned.
                let step_x = if note.x > 0.0 { -24.0 } else { 24.0 };
                let step_y = if note.y > 0.0 { -24.0 } else { 24.0 };
                (1..)
                    .flat_map(|distance| (0..=distance).map(move |y| (distance - y, y)))
                    .find_map(|(x, y)| {
                        let (dx, dy) = (f64::from(x) * step_x, f64::from(y) * step_y);
                        occupied.insert(position(note.x + dx, note.y + dy)).then_some((dx, dy))
                    })
                    .expect("the note grid has a free position")
            });
            note.x += dx;
            note.y += dy;
            if let Some(label) = note.appearance.as_mut().and_then(|style| style.get_mut("label")) {
                for (key, delta) in [("x", dx), ("y", dy)] {
                    if let Some(value) = label.get_mut(key)
                        && let Some(number) = value.as_f64()
                    {
                        *value = Value::from(number + delta);
                    }
                }
            }
            note
        })
        .collect()
}

async fn finish_reveal(state: &AppState, page: Uuid, round: Uuid) -> ApiResult<()> {
    let pending: Option<(Vec<u8>, Option<Uuid>)> = sqlx::query_as(
        "SELECT r.reveal_update, r.revealed_by FROM whiteboard_note_rounds r JOIN pages p ON p.id = r.page_id
         WHERE r.id = $1 AND r.page_id = $2 AND r.status = 'revealing' AND p.deleted_at IS NULL",
    )
    .bind(round)
    .bind(page)
    .fetch_optional(&state.db)
    .await?;
    if let Some((update, editor)) = pending {
        let room = state.rooms.get_or_load(state, page).await?;
        room.publish_note_reveal(state, &update, editor).await.map_err(ApiError::Internal)?;
        sqlx::query("UPDATE whiteboard_note_rounds SET status = 'revealed', reveal_update = NULL WHERE id = $1").bind(round).execute(&state.db).await?;
        state.rooms.notify_private_notes_changed(state, page);
    }
    Ok(())
}

pub async fn maintain(state: AppState) {
    let mut tick = tokio::time::interval(Duration::from_secs(15));
    loop {
        tick.tick().await;
        match sqlx::query_scalar("DELETE FROM whiteboard_note_rounds WHERE status = 'open' AND touched_at < now() - interval '7 days' RETURNING page_id")
            .fetch_all(&state.db)
            .await
        {
            Ok(pages) => {
                for page in pages {
                    state.rooms.notify_private_notes_changed(&state, page);
                }
            }
            Err(error) => tracing::warn!(%error, "could not expire private note rounds"),
        }
        let pending: Result<Vec<(Uuid, Uuid)>, _> = sqlx::query_as(
            "SELECT r.page_id, r.id FROM whiteboard_note_rounds r JOIN pages p ON p.id = r.page_id
             WHERE r.status = 'revealing' AND p.deleted_at IS NULL ORDER BY r.touched_at LIMIT 20",
        )
        .fetch_all(&state.db)
        .await;
        match pending {
            Ok(rounds) => {
                for (page, id) in rounds {
                    if let Err(error) = finish_reveal(&state, page, id).await {
                        tracing::warn!(page = %page, ?error, "could not finish revealing private notes");
                    }
                }
            }
            Err(error) => tracing::warn!(%error, "could not check pending private note reveals"),
        }
    }
}
