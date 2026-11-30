-- Read-only latest state of every room for analysts. Written only by Dex Attribute Store sync.
-- Create before the Dex Server starts. Primary key = the pieces of the Flow ID (room_{hotel_code}_{room_number}).
CREATE TABLE public.room_states (
  hotel_code               text NOT NULL,
  room_number              text NOT NULL,
  status                   text,          -- CLEAN_VACANT | OCCUPIED | NEEDS_CLEANING | OUT_OF_ORDER
  rate_class               text,
  housekeeping_notes       text,
  last_cleaned_at          timestamptz,
  registration_number      text,
  key_card_status          text,          -- PENDING | READY
  key_card_setup_id        text,
  key_card_lock_id         text,
  key_card_encoder_profile text,
  revision                 bigint,
  PRIMARY KEY (hotel_code, room_number)
);
CREATE TABLE IF NOT EXISTS dexzd_attribute_sync_fencing (
  store_name text NOT NULL, cluster_id text NOT NULL, scope text NOT NULL,
  fencing_token bigint NOT NULL, updated_at timestamptz NOT NULL,
  PRIMARY KEY (store_name, cluster_id, scope)
);
-- GRANT SELECT ON public.room_states TO analysts;   -- analysts get read-only access
-- GRANT SELECT, INSERT, UPDATE, DELETE ON public.room_states TO dex;
-- GRANT SELECT, INSERT, UPDATE ON dexzd_attribute_sync_fencing TO dex;
