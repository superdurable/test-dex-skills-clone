-- Run before the Dex Server starts. Dex never creates or migrates these tables.
CREATE TABLE public.room_states (
  hotel_code           text NOT NULL,
  room_number          text NOT NULL,
  status               text,
  rate_class           text,
  housekeeping_notes   text,
  last_cleaned_at      text,   -- RFC 3339 string; cast with last_cleaned_at::timestamptz
  keycard_result       text,
  revision             bigint,
  PRIMARY KEY (hotel_code, room_number)
);

CREATE TABLE IF NOT EXISTS dexzd_attribute_sync_fencing (
  store_name text NOT NULL, cluster_id text NOT NULL, scope text NOT NULL,
  fencing_token bigint NOT NULL, updated_at timestamptz NOT NULL,
  PRIMARY KEY (store_name, cluster_id, scope)
);

-- Dex Server connects as dex_writer (the only writer); analysts get read-only access.
-- CREATE ROLE dex_writer LOGIN PASSWORD '...';  CREATE ROLE analyst LOGIN PASSWORD '...';
GRANT SELECT, INSERT, UPDATE, DELETE ON public.room_states TO dex_writer;
GRANT SELECT, INSERT, UPDATE ON dexzd_attribute_sync_fencing TO dex_writer;
GRANT SELECT ON public.room_states TO analyst;
