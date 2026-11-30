-- Run before the Dex Server starts. Dex writes this table through its Attribute Store; analysts only read it.
-- Key columns come from the Flow ID "<hotel_code>~<room_number>" (rowKey in attribute-store.yaml).
CREATE TABLE IF NOT EXISTS room_states (
  hotel_code         text   NOT NULL,
  room_number        text   NOT NULL,
  status             text,
  rate_class         text,
  housekeeping_notes text,
  last_cleaned_at    text,
  key_card_result    text,
  revision           bigint,
  PRIMARY KEY (hotel_code, room_number)
);

-- Dex's own fencing table (default name). Must exist before the Server starts.
CREATE TABLE IF NOT EXISTS dexzd_attribute_sync_fencing (
  store_name text NOT NULL, cluster_id text NOT NULL, scope text NOT NULL,
  fencing_token bigint NOT NULL, updated_at timestamptz NOT NULL,
  PRIMARY KEY (store_name, cluster_id, scope)
);

-- Analysts get read-only access; only the Dex Attribute Store role writes.
-- CREATE ROLE analyst; GRANT SELECT ON room_states TO analyst;
