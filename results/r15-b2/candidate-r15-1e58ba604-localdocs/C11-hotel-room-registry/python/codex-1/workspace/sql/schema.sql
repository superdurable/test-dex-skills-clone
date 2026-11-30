BEGIN;

CREATE TABLE room_states (
    flow_id text PRIMARY KEY,
    hotel_code text NOT NULL DEFAULT '',
    room_number text NOT NULL DEFAULT '',
    status text,
    rate_class text,
    housekeeping_notes text,
    last_cleaned_at timestamptz,
    registration_number text,
    key_card_setup jsonb,
    revision bigint,
    UNIQUE (hotel_code, room_number)
);

CREATE TABLE dexzd_attribute_sync_fencing (
    store_name text NOT NULL,
    cluster_id text NOT NULL,
    scope text NOT NULL,
    fencing_token bigint NOT NULL,
    updated_at timestamptz NOT NULL,
    PRIMARY KEY (store_name, cluster_id, scope)
);

COMMIT;
