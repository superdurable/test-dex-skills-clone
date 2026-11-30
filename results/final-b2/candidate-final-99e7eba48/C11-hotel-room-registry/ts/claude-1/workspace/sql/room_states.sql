-- Run once before the Dex Server starts. Dex never creates or migrates these tables.
CREATE TABLE IF NOT EXISTS room_states (
  hotel_code          text NOT NULL,      -- key columns come from the Flow ID room.<hotel>.<number>
  room_number         text NOT NULL,
  status              text,               -- clean_vacant | occupied | needs_cleaning | out_of_order
  rate_class          text,
  housekeeping_notes  text,
  last_cleaned_at     text,               -- ISO-8601 as supplied by the device
  keycard_result      text,
  version             bigint,
  PRIMARY KEY (hotel_code, room_number)
);
CREATE TABLE IF NOT EXISTS dexzd_attribute_sync_fencing (
  store_name text NOT NULL, cluster_id text NOT NULL, scope text NOT NULL,
  fencing_token bigint NOT NULL, updated_at timestamptz NOT NULL,
  PRIMARY KEY (store_name, cluster_id, scope)
);
-- Analysts: read-only role.
-- CREATE ROLE analyst LOGIN; GRANT SELECT ON room_states TO analyst;
