use axum::Json;
use axum::extract::{Path, State};
use axum::http::header;
use axum::response::IntoResponse;
use chrono::{DateTime, Duration, Utc};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::app::AppState;
use crate::auth::{CurrentUser, MaybeUser};
use crate::authz::{Need, Principal, require_page};
use crate::error::{ApiError, ApiResult};

const MAX_SECONDS: i64 = 120 * 60;
const EXTENSION_MS: i64 = 60_000;

#[derive(sqlx::FromRow)]
struct Timer {
    revision: i64,
    remaining_ms: i64,
    ends_at: Option<DateTime<Utc>>,
}

#[derive(sqlx::FromRow)]
struct PageTimer {
    kind: String,
    #[sqlx(flatten)]
    timer: Timer,
    now: DateTime<Utc>,
}

#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
enum Status {
    Idle,
    Running,
    Paused,
    Finished,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    revision: i64,
    remaining_ms: i64,
    status: Status,
}

impl Timer {
    fn snapshot(&self, now: DateTime<Utc>) -> Snapshot {
        let (remaining_ms, status) = match self.ends_at {
            Some(end) if end > now => ((end - now).num_milliseconds().max(1), Status::Running),
            Some(_) => (0, Status::Finished),
            None if self.remaining_ms > 0 => (self.remaining_ms, Status::Paused),
            None => (0, Status::Idle),
        };
        Snapshot { revision: self.revision, remaining_ms, status }
    }
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "camelCase")]
enum Action {
    Start { seconds: i64 },
    Pause,
    Resume,
    Extend,
    Reset,
}

#[derive(Deserialize)]
pub struct Command {
    revision: i64,
    #[serde(flatten)]
    action: Action,
}

pub async fn get(State(state): State<AppState>, MaybeUser(user): MaybeUser, Path(id): Path<Uuid>) -> ApiResult<impl IntoResponse> {
    let p = Principal::load(&state, user).await?;
    require_page(&state, &p, id, Need::View).await?;
    let row: PageTimer = sqlx::query_as(
        "SELECT p.kind, COALESCE(t.revision, 0) AS revision, COALESCE(t.remaining_ms, 0) AS remaining_ms, t.ends_at, statement_timestamp() AS now
         FROM pages p LEFT JOIN whiteboard_timers t ON t.page_id = p.id WHERE p.id = $1 AND p.deleted_at IS NULL",
    )
    .bind(id)
    .fetch_optional(&state.db)
    .await?
    .ok_or(ApiError::NotFound("page"))?;
    if row.kind != "whiteboard" {
        return Err(ApiError::bad("Timers are only available on whiteboards"));
    }
    Ok(([(header::CACHE_CONTROL, "no-store")], Json(row.timer.snapshot(row.now))))
}

pub async fn command(
    State(state): State<AppState>,
    CurrentUser(user): CurrentUser,
    Path(id): Path<Uuid>,
    Json(req): Json<Command>,
) -> ApiResult<Json<Snapshot>> {
    let p = Principal::load(&state, Some(user)).await?;
    require_page(&state, &p, id, Need::Edit).await?;
    if let Action::Start { seconds } = req.action
        && !(1..=MAX_SECONDS).contains(&seconds)
    {
        return Err(ApiError::bad("The timer duration must be between 1 second and 120 minutes"));
    }
    let mut tx = state.db.begin().await?;
    let kind: Option<String> = sqlx::query_scalar("SELECT kind FROM pages WHERE id = $1 AND deleted_at IS NULL").bind(id).fetch_optional(&mut *tx).await?;
    if kind.ok_or(ApiError::NotFound("page"))? != "whiteboard" {
        return Err(ApiError::bad("Timers are only available on whiteboards"));
    }
    sqlx::query("INSERT INTO whiteboard_timers (page_id) VALUES ($1) ON CONFLICT DO NOTHING").bind(id).execute(&mut *tx).await?;
    let mut timer: Timer =
        sqlx::query_as("SELECT revision, remaining_ms, ends_at FROM whiteboard_timers WHERE page_id = $1 FOR UPDATE").bind(id).fetch_one(&mut *tx).await?;
    if req.revision != timer.revision {
        return Err(ApiError::conflict_t("The timer changed. Try again.", &[]));
    }
    // Take the database time after locking so a concurrent command cannot advance the clock for this command.
    let now: DateTime<Utc> = sqlx::query_scalar("SELECT clock_timestamp()").fetch_one(&mut *tx).await?;
    let current = timer.snapshot(now);
    let (remaining_ms, ends_at) = match (req.action, current.status) {
        (Action::Start { seconds }, Status::Idle | Status::Finished) => (0, Some(now + Duration::seconds(seconds))),
        (Action::Pause, Status::Running) => (current.remaining_ms, None),
        (Action::Resume, Status::Paused) => (0, Some(now + Duration::milliseconds(current.remaining_ms))),
        (Action::Extend, Status::Running | Status::Paused) => {
            let extended = (current.remaining_ms + EXTENSION_MS).min(MAX_SECONDS * 1000);
            if current.status == Status::Running { (0, Some(now + Duration::milliseconds(extended))) } else { (extended, None) }
        }
        (Action::Reset, _) => (0, None),
        _ => return Err(ApiError::conflict_t("The timer changed. Try again.", &[])),
    };
    timer.revision += 1;
    timer.remaining_ms = remaining_ms;
    timer.ends_at = ends_at;
    sqlx::query("UPDATE whiteboard_timers SET revision = $2, remaining_ms = $3, ends_at = $4 WHERE page_id = $1")
        .bind(id)
        .bind(timer.revision)
        .bind(timer.remaining_ms)
        .bind(timer.ends_at)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(Json(timer.snapshot(now)))
}
