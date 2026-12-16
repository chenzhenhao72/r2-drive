-- Durable purge intent must commit before removing any remote object.
ALTER TABLE nodes ADD COLUMN purge_started_at timestamptz;
ALTER TABLE nodes ADD COLUMN purge_root_id uuid;

-- Persist the expected multipart manifest across an ambiguous completion.
ALTER TABLE uploads ADD COLUMN parts_digest text;

CREATE INDEX nodes_purge_root_idx ON nodes (purge_root_id) WHERE purge_root_id IS NOT NULL;
