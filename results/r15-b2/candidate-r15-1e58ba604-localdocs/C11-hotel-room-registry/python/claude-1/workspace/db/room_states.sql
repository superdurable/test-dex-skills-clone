-- Table written by Dex Attribute Store sync (one row per room). Analysts only SELECT.
CREATE TABLE room_states (
  hotel_code text NOT NULL,
  room_number text NOT NULL,
  room_status text, rate_class text, housekeeping_notes text,
  last_cleaned_at timestamptz, registration_number text,
  key_card_setup_id text, key_card_lock_id text, key_card_encoder_profile text,
  version bigint,
  PRIMARY KEY (hotel_code, room_number)
);
-- Also create dexzd_attribute_sync_fencing (see Dex docs) and grant the sync role INSERT/UPDATE/SELECT.
