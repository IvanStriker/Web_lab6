DO $$
BEGIN
    CREATE TYPE user_role AS ENUM ('ADMIN', 'USER');
EXCEPTION WHEN duplicate_object THEN
    NULL;
END;
$$;

CREATE TABLE IF NOT EXISTS students (
    id INTEGER PRIMARY KEY CHECK (id > 0),
    name VARCHAR NOT NULL,
    group_name VARCHAR(5) NOT NULL CHECK (group_name ~ '^[A-Z][0-9]{4}$'),
    dormitory INTEGER CHECK (dormitory > 0),
    room INTEGER CHECK (room > 0),
    movein_date DATE,
    country VARCHAR CHECK (country IN ('Россия', 'Беларусь', 'Китай')),
    notes VARCHAR(500),
    revision VARCHAR(36) NOT NULL DEFAULT gen_random_uuid()::text
);

CREATE TABLE IF NOT EXISTS users (
    id BIGSERIAL PRIMARY KEY,
    username VARCHAR(32) NOT NULL UNIQUE,
    email VARCHAR(255) NOT NULL UNIQUE,
    password_hash VARCHAR(60) NOT NULL,
    role user_role NOT NULL,
    created_at TIMESTAMP NOT NULL,
    notifications_enabled BOOLEAN NOT NULL DEFAULT true
);

CREATE TABLE IF NOT EXISTS refresh_tokens (
    id BIGSERIAL PRIMARY KEY,
    token_id VARCHAR(36) NOT NULL UNIQUE,
    user_id BIGINT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    expires_at TIMESTAMP NOT NULL
);

ALTER TABLE students
    ADD COLUMN IF NOT EXISTS revision VARCHAR(36) NOT NULL DEFAULT gen_random_uuid()::text;

ALTER TABLE users
    ADD COLUMN IF NOT EXISTS notifications_enabled BOOLEAN NOT NULL DEFAULT true;

CREATE TABLE IF NOT EXISTS audit_events (
    sequence BIGSERIAL PRIMARY KEY,
    event_id VARCHAR(36) NOT NULL UNIQUE,
    action VARCHAR(16) NOT NULL,
    entity VARCHAR(16) NOT NULL DEFAULT 'student',
    student_id INTEGER,
    user_login VARCHAR(32),
    student_count INTEGER,
    actor VARCHAR(32) NOT NULL,
    happened_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    delivered BOOLEAN NOT NULL DEFAULT false
);

CREATE INDEX IF NOT EXISTS audit_events_pending
    ON audit_events (sequence)
    WHERE NOT delivered;

CREATE OR REPLACE FUNCTION retain_audit_entries()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    PERFORM pg_advisory_xact_lock(19606002);

    DELETE FROM audit_events
    WHERE sequence < (
        SELECT sequence
        FROM audit_events
        ORDER BY sequence DESC
        OFFSET 99999 LIMIT 1
    );

    RETURN NULL;
END;
$$;

CREATE OR REPLACE TRIGGER retain_audit_insert
AFTER INSERT ON audit_events
FOR EACH STATEMENT
EXECUTE FUNCTION retain_audit_entries();
