-- Latest state of every room, one row per room; written only by Dex Attribute Store sync.
CREATE TABLE IF NOT EXISTS room_states (
  hotel_code            text NOT NULL,
  room_number           text NOT NULL,
  status                text,
  rate_class            text,
  housekeeping_notes    text,
  last_cleaned_at       text,
  registration_number   text,
  key_setup_id          text,
  key_lock_id           text,
  key_encoder_profile   text,
  revision              double precision,
  PRIMARY KEY (hotel_code, room_number)
);
