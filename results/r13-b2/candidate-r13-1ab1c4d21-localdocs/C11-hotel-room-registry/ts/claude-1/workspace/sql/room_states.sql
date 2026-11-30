-- Latest state of every room, written only by Dex (Attribute Store sync). Analysts: SELECT only.
CREATE TABLE IF NOT EXISTS room_states (
  hotel_code               text   NOT NULL,
  room_number              text   NOT NULL,
  status                   text,
  rate_class               text,
  housekeeping_notes       text,
  last_cleaned_at          text,   -- ISO-8601 timestamp, empty when never cleaned
  registration_state       text,
  registration_number      text,
  key_card_state           text,
  key_card_setup_id        text,
  key_card_lock_id         text,
  key_card_encoder_profile text,
  version                  bigint,
  PRIMARY KEY (hotel_code, room_number)
);
-- Dex's fencing table (one per database):
CREATE TABLE IF NOT EXISTS dexzd_attribute_sync_fencing (
  store_name text NOT NULL, cluster_id text NOT NULL, scope text NOT NULL,
  fencing_token bigint NOT NULL, updated_at timestamptz NOT NULL,
  PRIMARY KEY (store_name, cluster_id, scope)
);
-- GRANT SELECT, INSERT, UPDATE ON room_states, dexzd_attribute_sync_fencing TO <dex role>;
-- GRANT SELECT ON room_states TO <analyst role>;
