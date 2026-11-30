-- Create before starting the Dex Server with deploy/attribute-store.yaml. Analysts only SELECT.
CREATE TABLE room_states (
  hotel_code               text NOT NULL,
  room_number              text NOT NULL,
  status                   text,          -- clean_vacant | occupied | needs_cleaning | out_of_order
  rate_class               text,
  housekeeping_notes       text,
  last_cleaned_at          timestamptz,
  registration_number      text,
  key_card_setup_id        text,
  key_card_lock_id         text,
  key_card_encoder_profile text,
  revision                 bigint,
  PRIMARY KEY (hotel_code, room_number)
);

CREATE TABLE dexzd_attribute_sync_fencing (
  store_name text NOT NULL,
  cluster_id text NOT NULL,
  scope text NOT NULL,
  fencing_token bigint NOT NULL,
  updated_at timestamptz NOT NULL,
  PRIMARY KEY (store_name, cluster_id, scope)
);
-- GRANT SELECT, INSERT, UPDATE ON room_states, dexzd_attribute_sync_fencing TO <dex role>;
-- GRANT SELECT ON room_states TO <analyst role>;
