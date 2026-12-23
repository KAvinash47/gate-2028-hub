-- GATE 2028 Hub V3: Web Push subscriptions (RFC 8291 / VAPID) for daily streak & Saturday FacePrep reminders

CREATE TABLE IF NOT EXISTS push_subscriptions (
    id                      BIGSERIAL PRIMARY KEY,
    owner_id                VARCHAR(128) NOT NULL,
    endpoint                TEXT         NOT NULL,
    p256dh                  TEXT         NOT NULL,
    auth                    TEXT         NOT NULL,
    tz                      VARCHAR(64)  NOT NULL DEFAULT 'Asia/Kolkata',
    reminder_hour           SMALLINT     NOT NULL DEFAULT 21 CHECK (reminder_hour BETWEEN 0 AND 23),
    faceprep_alerts         BOOLEAN      NOT NULL DEFAULT TRUE,
    enabled                 BOOLEAN      NOT NULL DEFAULT TRUE,
    last_streak_sent_date   DATE,
    last_faceprep_sent_date DATE,
    created_at              TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    updated_at              TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    UNIQUE (owner_id, endpoint)
);
