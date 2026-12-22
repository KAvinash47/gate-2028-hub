-- GATE 2028 Hub initial schema (PostgreSQL 16+)
-- owner_id defaults to single owner now and cleanly holds Google OAuth2 'sub' later.

CREATE TABLE IF NOT EXISTS user_app_state (
    owner_id       VARCHAR(128) NOT NULL,
    app_key        VARCHAR(32)  NOT NULL CHECK (app_key IN ('planner', 'tracker', 'syllabus')),
    payload        JSONB        NOT NULL,
    updated_at_ms  BIGINT       NOT NULL,
    updated_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    PRIMARY KEY (owner_id, app_key)
);

CREATE INDEX IF NOT EXISTS idx_user_app_state_owner
    ON user_app_state (owner_id);
