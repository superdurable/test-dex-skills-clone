-- Run once, before the Dex Server starts. Dex never creates or migrates these tables.
-- Analysts get read-only access; only the Dex Server role writes.
CREATE TABLE IF NOT EXISTS public.room_states (
  hotel_code          text NOT NULL,
  room_number         text NOT NULL,
  status              text,
  rate_class          text,
  housekeeping_notes  text,
  last_cleaned_at     timestamptz,
  key_card_status     text,
  key_card_reference  text,
  revision            bigint,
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
-- GRANT SELECT, INSERT, UPDATE ON public.room_states, dexzd_attribute_sync_fencing TO <dex_server_role>;
-- GRANT SELECT ON public.room_states TO <analyst_role>;
