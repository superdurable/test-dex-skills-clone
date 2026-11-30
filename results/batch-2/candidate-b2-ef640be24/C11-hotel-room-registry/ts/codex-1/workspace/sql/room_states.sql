CREATE TABLE room_states (
  flow_id text PRIMARY KEY,
  room jsonb,
  revision bigint
);
CREATE TABLE dexzd_attribute_sync_fencing (
  store_name text NOT NULL,
  cluster_id text NOT NULL,
  scope text NOT NULL,
  fencing_token bigint NOT NULL,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (store_name, cluster_id, scope)
);
-- Grant SELECT, INSERT, UPDATE on both tables to the Dex server role.
-- Example: SELECT room->>'hotelCode', room->>'roomNumber', room->>'status' FROM room_states;
