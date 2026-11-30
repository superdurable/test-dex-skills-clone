-- Read-only table for revenue analysts; Dex projects HotelRoomFlow Attributes into it.
-- Column names equal the synced Attribute names.
CREATE TABLE room_states (
    hotel_code TEXT NOT NULL,
    room_number TEXT NOT NULL,
    registration_number TEXT,
    status TEXT,
    rate_class TEXT,
    housekeeping_notes TEXT,
    -- A string Attribute holding RFC 3339; cast with last_cleaned_at::timestamptz in queries.
    last_cleaned_at TEXT,
    key_card_setup JSONB,
    key_card_error TEXT,
    PRIMARY KEY (hotel_code, room_number)
);

-- server-zd requires this fencing table in every synced database.
CREATE TABLE dexzd_attribute_sync_fencing (
    store_name TEXT NOT NULL,
    cluster_id TEXT NOT NULL,
    scope TEXT NOT NULL,
    fencing_token BIGINT NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (store_name, cluster_id, scope)
);
