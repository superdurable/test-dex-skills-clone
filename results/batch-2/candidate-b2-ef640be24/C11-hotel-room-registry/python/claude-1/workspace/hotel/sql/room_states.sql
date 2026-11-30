-- Run before the Dex Server starts. Dex never creates or migrates these tables.
CREATE TABLE IF NOT EXISTS room_states (
  hotel_code         text NOT NULL,
  room_number        text NOT NULL,
  status             text,
  rate_class         text,
  housekeeping_notes text,
  last_cleaned       timestamptz,
  key_card_status    text,
  key_card_ref       text,
  version            bigint,
  PRIMARY KEY (hotel_code, room_number)
);

CREATE TABLE IF NOT EXISTS dexzd_attribute_sync_fencing (
  store_name text NOT NULL,
  cluster_id text NOT NULL,
  scope text NOT NULL,
  fencing_token bigint NOT NULL,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (store_name, cluster_id, scope)
);

-- dex_writer: the role Dex Server connects as. analyst: read-only for revenue analysts.
-- (create the roles first; names are examples)
GRANT SELECT, INSERT, UPDATE ON room_states TO dex_writer;
GRANT SELECT, INSERT, UPDATE ON dexzd_attribute_sync_fencing TO dex_writer;
GRANT SELECT ON room_states TO analyst;
