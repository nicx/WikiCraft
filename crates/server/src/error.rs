use axum::Json;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use serde_json::json;

pub type ApiResult<T> = Result<T, ApiError>;

#[derive(Debug, thiserror::Error)]
pub enum ApiError {
    #[error("authentication required")]
    Unauthorized,
    #[error("forbidden")]
    Forbidden,
    /// forbidden, with a reason for the caller
    #[error("{0}")]
    Denied(String),
    #[error("{0} not found")]
    NotFound(&'static str),
    #[error("{0}")]
    BadRequest(String),
    #[error("{0}")]
    Conflict(String),
    #[error("payload too large")]
    TooLarge,
    /// A message with `{name}` placeholders: English in `message`, and `template` + `vars` in the
    /// response so that the browser can show it in the reader's language (see `bad_t`).
    #[error("{}", fill(key, vars))]
    Text { kind: TextKind, key: &'static str, vars: Vec<(&'static str, String)> },
    #[error("internal error")]
    Internal(#[from] anyhow::Error),
}

/// The status of an [`ApiError::Text`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TextKind {
    BadRequest,
    Conflict,
    Denied,
}

fn fill(key: &str, vars: &[(&'static str, String)]) -> String {
    vars.iter().fold(key.to_string(), |s, (name, value)| s.replace(&format!("{{{name}}}"), value))
}

fn text(kind: TextKind, key: &'static str, vars: &[(&'static str, &dyn std::fmt::Display)]) -> ApiError {
    ApiError::Text { kind, key, vars: vars.iter().map(|(n, v)| (*n, v.to_string())).collect() }
}

impl ApiError {
    pub fn bad(msg: impl Into<String>) -> Self {
        Self::BadRequest(msg.into())
    }

    /// A 400 with `{name}` placeholders, which `web/scripts/i18n.mjs extract` adds to the catalogs:
    /// the key is the English text, each `{name}` gets its value from `vars` (`&[("name", &name)]`).
    pub fn bad_t(key: &'static str, vars: &[(&'static str, &dyn std::fmt::Display)]) -> Self {
        text(TextKind::BadRequest, key, vars)
    }

    /// A 409 with placeholders, like [`ApiError::bad_t`].
    pub fn conflict_t(key: &'static str, vars: &[(&'static str, &dyn std::fmt::Display)]) -> Self {
        text(TextKind::Conflict, key, vars)
    }

    /// A 403 with a reason with placeholders, like [`ApiError::bad_t`].
    pub fn denied_t(key: &'static str, vars: &[(&'static str, &dyn std::fmt::Display)]) -> Self {
        text(TextKind::Denied, key, vars)
    }
}

impl From<sqlx::Error> for ApiError {
    fn from(e: sqlx::Error) -> Self {
        if let sqlx::Error::RowNotFound = e {
            return ApiError::NotFound("resource");
        }
        if let Some(db) = e.as_database_error() {
            if db.is_unique_violation() {
                return ApiError::Conflict("already exists".into());
            }
            if db.is_foreign_key_violation() {
                return ApiError::BadRequest("referenced resource does not exist".into());
            }
        }
        ApiError::Internal(e.into())
    }
}

impl From<serde_json::Error> for ApiError {
    fn from(e: serde_json::Error) -> Self {
        ApiError::BadRequest(format!("invalid JSON: {e}"))
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let (status, code) = match &self {
            ApiError::Unauthorized => (StatusCode::UNAUTHORIZED, "unauthorized"),
            ApiError::Forbidden | ApiError::Denied(_) => (StatusCode::FORBIDDEN, "forbidden"),
            ApiError::NotFound(_) => (StatusCode::NOT_FOUND, "not_found"),
            ApiError::BadRequest(_) => (StatusCode::BAD_REQUEST, "bad_request"),
            ApiError::Conflict(_) => (StatusCode::CONFLICT, "conflict"),
            ApiError::TooLarge => (StatusCode::PAYLOAD_TOO_LARGE, "too_large"),
            ApiError::Text { kind: TextKind::BadRequest, .. } => (StatusCode::BAD_REQUEST, "bad_request"),
            ApiError::Text { kind: TextKind::Conflict, .. } => (StatusCode::CONFLICT, "conflict"),
            ApiError::Text { kind: TextKind::Denied, .. } => (StatusCode::FORBIDDEN, "forbidden"),
            ApiError::Internal(e) => {
                tracing::error!(error = ?e, "internal error");
                (StatusCode::INTERNAL_SERVER_ERROR, "internal")
            }
        };
        let mut body = json!({ "error": code, "message": self.to_string() });
        if let ApiError::Text { key, vars, .. } = &self {
            body["template"] = json!(key);
            body["vars"] = vars.iter().map(|(n, v)| (n.to_string(), json!(v))).collect::<serde_json::Map<_, _>>().into();
        }
        (status, Json(body)).into_response()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn text_errors_carry_template_and_vars() {
        let e = ApiError::bad_t("{name} is longer than {max} characters", &[("name", &"Title"), ("max", &200)]);
        assert_eq!(e.to_string(), "Title is longer than 200 characters");
        let res = e.into_response();
        assert_eq!(res.status(), StatusCode::BAD_REQUEST);
        let body = axum::body::to_bytes(res.into_body(), 1 << 16).await.unwrap();
        let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(
            v,
            json!({"error": "bad_request", "message": "Title is longer than 200 characters", "template": "{name} is longer than {max} characters", "vars": {"name": "Title", "max": "200"}})
        );
        assert_eq!(
            ApiError::denied_t("{name} can't open this space; a space admin can add them", &[("name", &"Ann")]).into_response().status(),
            StatusCode::FORBIDDEN
        );
        assert_eq!(ApiError::conflict_t("a space with key {key} already exists", &[("key", &"K")]).into_response().status(), StatusCode::CONFLICT);
    }
}
