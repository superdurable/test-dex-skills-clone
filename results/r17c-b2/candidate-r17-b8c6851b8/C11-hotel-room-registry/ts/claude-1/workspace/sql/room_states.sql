-- Latest state of every room. Written only by Dex Attribute Store sync (never directly); read-only for analysts.
CREATE TABLE public.room_states (
  hotel_code               text NOT NULL,   -- from the Flow ID (URL-encoded; identical for plain codes)
  room_number              text NOT NULL,
  status                   text,            -- clean_vacant | occupied | needs_cleaning | out_of_order
  rate_class               text,
  housekeeping_notes       text,
  last_cleaned_at          text,            -- RFC 3339 UTC
  registration_number      text,
  key_card_state           text,            -- pending | ready | failed
  key_card_setup_id        text,
  key_card_lock_id         text,
  key_card_encoder_profile text,
  version                  bigint,
  PRIMARY KEY (hotel_code, room_number)
);
-- plus the fencing table from the Dex docs (dexzd_attribute_sync_fencing).
