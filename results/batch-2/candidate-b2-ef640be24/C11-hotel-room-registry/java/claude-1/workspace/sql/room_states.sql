-- Read-only latest state of every room, written only by Dex Attribute Store sync.
-- Create BEFORE the Dex Server starts. Analysts: grant SELECT only.
CREATE TABLE IF NOT EXISTS room_states (
    hotel_code         text   NOT NULL,   -- key columns come from the Flow ID (rowKey)
    room_number        text   NOT NULL,
    status             text,              -- CLEAN_VACANT | OCCUPIED | NEEDS_CLEANING | OUT_OF_ORDER
    rate_class         text,
    housekeeping_notes text,
    last_cleaned_at    timestamptz,
    key_card_result    text,              -- PENDING until key-card setup finishes
    revision           bigint,
    PRIMARY KEY (hotel_code, room_number)
);

-- Dex fencing table (required by Attribute Store sync).
CREATE TABLE IF NOT EXISTS dexzd_attribute_sync_fencing (
    store_name text NOT NULL, cluster_id text NOT NULL, scope text NOT NULL,
    fencing_token bigint NOT NULL, updated_at timestamptz NOT NULL,
    PRIMARY KEY (store_name, cluster_id, scope));

-- Example analyst role:
-- CREATE ROLE analyst LOGIN; GRANT SELECT ON room_states TO analyst;
