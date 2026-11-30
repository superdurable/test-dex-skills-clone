-- Tables for the Attribute Store sync. Revenue analysts only read room_states.
-- hotel_code / room_number are the row key (Flow ID "room~<hotel>~<room>").
CREATE TABLE public.room_states (
  hotel_code               text   NOT NULL,
  room_number              text   NOT NULL,
  status                   text,   -- CLEAN_VACANT | OCCUPIED | NEEDS_CLEANING | OUT_OF_ORDER
  rate_class               text,
  housekeeping_notes       text,
  last_cleaned_at          text,   -- ISO-8601 UTC; cast with ::timestamptz
  registration_number      text,
  key_card_state           text,   -- PENDING | READY | FAILED
  key_card_setup_id        text,
  key_card_lock_id         text,
  key_card_encoder_profile text,
  revision                 bigint,
  PRIMARY KEY (hotel_code, room_number)
);

CREATE TABLE dexzd_attribute_sync_fencing (
  store_name text NOT NULL, cluster_id text NOT NULL, scope text NOT NULL,
  fencing_token bigint NOT NULL, updated_at timestamptz NOT NULL,
  PRIMARY KEY (store_name, cluster_id, scope)
);
-- GRANT SELECT, INSERT, UPDATE ON room_states, dexzd_attribute_sync_fencing TO <role server-zd uses>;
-- GRANT SELECT ON room_states TO <analyst role>;
