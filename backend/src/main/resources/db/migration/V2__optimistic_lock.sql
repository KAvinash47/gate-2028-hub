-- GATE 2028 Hub V2: optimistic locking, payload byte tracking, and 'mocks' app_key (PostgreSQL 16+/18+)

DROP INDEX IF EXISTS idx_user_app_state_owner;

ALTER TABLE user_app_state
    ADD COLUMN IF NOT EXISTS version BIGINT NOT NULL DEFAULT 1;

ALTER TABLE user_app_state
    ADD COLUMN IF NOT EXISTS payload_bytes INT NOT NULL DEFAULT 0;

UPDATE user_app_state
    SET payload_bytes = octet_length(payload::text)
    WHERE payload_bytes = 0;

ALTER TABLE user_app_state
    DROP CONSTRAINT IF EXISTS user_app_state_app_key_check;

ALTER TABLE user_app_state
    ADD CONSTRAINT user_app_state_app_key_check
    CHECK (app_key IN ('planner', 'tracker', 'syllabus', 'mocks'));
