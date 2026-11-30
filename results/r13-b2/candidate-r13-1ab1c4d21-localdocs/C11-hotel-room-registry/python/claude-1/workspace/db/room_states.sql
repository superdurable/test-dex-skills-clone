-- Table fed by Dex Attribute Store sync (one row per room). Dex never creates it. Analysts: SELECT only.
CREATE TABLE room_states (
  hotel_code text NOT NULL,
  room_number text NOT NULL,
  status text, rate_class text, housekeeping_notes text,
  last_cleaned_at text,               -- ISO-8601 UTC text; cast with ::timestamptz
  registration_number text,
  key_card_setup_id text, key_card_lock_id text, key_card_encoder_profile text,
  version bigint,
  PRIMARY KEY (hotel_code, room_number)
);
-- Fencing table required by Dex per database:
CREATE TABLE dexzd_attribute_sync_fencing (
  store_name text NOT NULL, cluster_id text NOT NULL, scope text NOT NULL,
  fencing_token bigint NOT NULL, updated_at timestamptz NOT NULL,
  PRIMARY KEY (store_name, cluster_id, scope));
-- GRANT SELECT, INSERT, UPDATE ON room_states, dexzd_attribute_sync_fencing TO <dex role>;
-- GRANT SELECT ON room_states TO <analyst role>;   (analysts get no write grants)
