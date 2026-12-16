CREATE SEQUENCE chat_activity_seq AS bigint;
CREATE TABLE chat_conversations (
  id uuid PRIMARY KEY,
  user_low uuid NOT NULL REFERENCES users(id),
  user_high uuid NOT NULL REFERENCES users(id),
  requested_by uuid NOT NULL REFERENCES users(id),
  state text NOT NULL CHECK (state IN ('pending','accepted','rejected')),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  revision bigint NOT NULL DEFAULT nextval('chat_activity_seq'),
  UNIQUE(user_low,user_high),
  CHECK (user_low < user_high AND requested_by IN (user_low,user_high))
);
CREATE INDEX chat_conversations_high ON chat_conversations(user_high);
CREATE TABLE chat_members (
  conversation_id uuid NOT NULL REFERENCES chat_conversations(id),
  user_id uuid NOT NULL REFERENCES users(id),
  cleared_through bigint NOT NULL DEFAULT 0 CHECK(cleared_through >= 0),
  retention_seconds integer CHECK(retention_seconds BETWEEN 1 AND 31536000),
  PRIMARY KEY(conversation_id,user_id)
);
-- Keep non-content receipts even after deletion so in-flight retries cannot resurrect burned data.
CREATE TABLE chat_send_receipts (
  conversation_id uuid NOT NULL,
  sender_id uuid NOT NULL,
  client_id uuid NOT NULL,
  id uuid NOT NULL UNIQUE,
  seq bigint GENERATED ALWAYS AS IDENTITY UNIQUE,
  PRIMARY KEY(conversation_id,sender_id,client_id),
  FOREIGN KEY(conversation_id,sender_id) REFERENCES chat_members(conversation_id,user_id)
);
CREATE INDEX chat_send_receipts_conversation_seq ON chat_send_receipts(conversation_id,seq DESC);
CREATE TABLE chat_messages (
  id uuid PRIMARY KEY REFERENCES chat_send_receipts(id),
  seq bigint NOT NULL UNIQUE REFERENCES chat_send_receipts(seq),
  conversation_id uuid NOT NULL,
  sender_id uuid NOT NULL,
  kind text NOT NULL CHECK(kind IN ('text','image','video')),
  text_content text CHECK(char_length(text_content) BETWEEN 1 AND 5000),
  node_id uuid REFERENCES nodes(id),
  attachment_id uuid UNIQUE,
  name text,
  mime_type text,
  size_bytes bigint,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  read_at timestamptz,
  expires_at timestamptz,
  burn_after_seconds integer CHECK(burn_after_seconds BETWEEN 1 AND 31536000),
  FOREIGN KEY(conversation_id,sender_id) REFERENCES chat_members(conversation_id,user_id),
  CHECK ((kind='text' AND text_content IS NOT NULL AND num_nonnulls(node_id,attachment_id,name,mime_type,size_bytes)=0)
      OR (kind!='text' AND text_content IS NULL AND num_nonnulls(node_id,attachment_id)=1
          AND name IS NOT NULL AND mime_type IS NOT NULL AND (size_bytes > 0) IS TRUE)),
  CHECK ((expires_at IS NOT NULL) = (read_at IS NOT NULL AND burn_after_seconds IS NOT NULL))
);
CREATE INDEX chat_messages_conversation_seq ON chat_messages(conversation_id,seq DESC);
CREATE INDEX chat_messages_expiry ON chat_messages(expires_at) WHERE expires_at IS NOT NULL;

-- Keep chat deployable on the legacy roles schema, but do not bypass an
-- installed per-file policy. Bind the policy to this application's schema.
CREATE FUNCTION chat_can_share_node(sender uuid, node uuid) RETURNS boolean
LANGUAGE plpgsql STABLE AS $$
DECLARE allowed boolean;
BEGIN
  IF to_regprocedure(format('%I.storage_has_permission(uuid,text,uuid,uuid)',current_schema())) IS NULL THEN
    RETURN true;
  END IF;
  EXECUTE format('SELECT %1$I.storage_has_permission($1,''shares.manage'',$1,$2)
                   AND %1$I.storage_has_permission($1,''files.preview'',$1,$2)',current_schema())
    INTO allowed USING sender, node;
  RETURN allowed IS TRUE;
END $$;
