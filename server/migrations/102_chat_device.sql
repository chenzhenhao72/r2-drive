-- Existing messages keep their original open/burn state. Excluding those rows
-- from badges avoids fabricating a receipt or starting an old burn timer.
ALTER TABLE chat_messages
  ADD COLUMN badge_eligible boolean NOT NULL DEFAULT false,
  ADD COLUMN seen_at timestamptz,
  ADD COLUMN device_digest text,
  -- Private verifier for a device delivery; never include in message projections.
  ADD COLUMN device_receipt_commitment text,
  ADD COLUMN delivered_at timestamptz;
-- Writers opt in per recipient at send time. Older binaries keep the false default.

-- chat_messages_check is the message-shape CHECK from 100_chat.sql.
ALTER TABLE chat_messages DROP CONSTRAINT chat_messages_check,
  ADD CONSTRAINT chat_message_shape CHECK (
    (kind='text' AND text_content IS NOT NULL
      AND num_nonnulls(node_id,attachment_id,device_digest,name,mime_type,size_bytes)=0)
    OR (kind IN ('image','video') AND text_content IS NULL
      AND num_nonnulls(node_id,attachment_id,device_digest)=1
      AND name IS NOT NULL AND mime_type IS NOT NULL AND (size_bytes>0) IS TRUE)),
  ADD CONSTRAINT chat_device_size CHECK (device_digest IS NULL OR size_bytes BETWEEN 1 AND 536870912),
  ADD CONSTRAINT chat_device_digest_format CHECK (device_digest ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT chat_device_commitment_format CHECK (
    (device_digest IS NULL) = (device_receipt_commitment IS NULL)
    AND (device_receipt_commitment IS NULL OR device_receipt_commitment ~ '^[0-9a-f]{64}$')),
  ADD CONSTRAINT chat_device_receipt_state CHECK (
    (delivered_at IS NULL OR device_digest IS NOT NULL) AND
    (device_digest IS NULL OR delivered_at IS NOT NULL OR (seen_at IS NULL AND read_at IS NULL)));

CREATE INDEX chat_messages_unseen ON chat_messages(conversation_id, sender_id, seq)
  WHERE badge_eligible AND seen_at IS NULL AND read_at IS NULL;
CREATE INDEX chat_messages_device_pending ON chat_messages(conversation_id,seq)
  WHERE device_digest IS NOT NULL AND delivered_at IS NULL;

-- Each session polls independently; a stalled transfer at the start of a
-- conversation must not hide subsequent offers in this or another conversation.
CREATE TABLE chat_device_poll (
  session_id text PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  after_seq bigint NOT NULL DEFAULT 0,
  through_seq bigint NOT NULL DEFAULT 0
);
