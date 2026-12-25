-- GATE 2028 Hub V4: Encrypted Google Drive OAuth2 refresh tokens for zero-click permanent sync

CREATE TABLE IF NOT EXISTS gdrive_tokens (
    owner_id        VARCHAR(128) PRIMARY KEY,
    enc_refresh     TEXT         NOT NULL,
    enc_iv          VARCHAR(64)  NOT NULL,
    token_scope     TEXT         NOT NULL DEFAULT 'https://www.googleapis.com/auth/drive.file',
    google_email    VARCHAR(255),
    created_at_ms   BIGINT       NOT NULL,
    updated_at_ms   BIGINT       NOT NULL
);
