-- This ledger survives chat/user/message removal until object absence has been
-- confirmed. No cascading FK may silently discard recoverable storage work.
CREATE TABLE chat_attachments (
  id uuid PRIMARY KEY,
  conversation_id uuid NOT NULL,
  sender_id uuid NOT NULL,
  object_key text GENERATED ALWAYS AS ('chat-media/' || id::text) STORED UNIQUE,
  name text NOT NULL,
  mime_type text NOT NULL,
  size_bytes bigint NOT NULL CHECK (size_bytes BETWEEN 1 AND 536870912),
  state text NOT NULL CHECK (state IN ('initializing','uploading','completed','claimed','abandoned')),
  r2_upload_id text,
  expires_at timestamptz NOT NULL,
  next_cleanup_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  cleanup_attempts integer NOT NULL DEFAULT 0 CHECK (cleanup_attempts >= 0),
  CHECK (state <> 'uploading' OR r2_upload_id IS NOT NULL)
);
CREATE INDEX chat_attachments_next_cleanup_idx ON chat_attachments(next_cleanup_at, id);
