CREATE TABLE room_states (
  flow_id text PRIMARY KEY,
  hotel_code text,
  room_number text,
  room jsonb,
  revision bigint
);
CREATE TABLE dexzd_attribute_sync_fencing (
  store_name text NOT NULL, cluster_id text NOT NULL, scope text NOT NULL,
  fencing_token bigint NOT NULL, updated_at timestamptz NOT NULL,
  PRIMARY KEY (store_name, cluster_id, scope)
);
-- Grant the Dex server role SELECT, INSERT, UPDATE on both tables.
-- Analysts need SELECT on room_states only.
