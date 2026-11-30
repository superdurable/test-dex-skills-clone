CREATE TABLE IF NOT EXISTS room_states (
  flow_id text PRIMARY KEY,
  hotel_code text, room_number text, status text, rate_class text,
  housekeeping_notes text, last_cleaned timestamptz, key_card_result text, revision bigint
);
CREATE TABLE IF NOT EXISTS dexzd_attribute_sync_fencing (
  store_name text NOT NULL, cluster_id text NOT NULL, scope text NOT NULL,
  fencing_token bigint NOT NULL, updated_at timestamptz NOT NULL,
  PRIMARY KEY (store_name, cluster_id, scope)
);
