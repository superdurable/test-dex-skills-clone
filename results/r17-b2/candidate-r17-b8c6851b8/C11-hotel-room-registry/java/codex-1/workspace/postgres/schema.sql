BEGIN;

CREATE TABLE public.room_states (
    hotel_code text NOT NULL,
    room_number text NOT NULL,
    revision bigint,
    status text,
    rate_class text,
    housekeeping_notes text,
    last_cleaned_at text,
    registration_number text,
    key_card_setup jsonb,
    PRIMARY KEY (hotel_code, room_number)
);

CREATE TABLE public.dexzd_attribute_sync_fencing (
    store_name text NOT NULL,
    cluster_id text NOT NULL,
    scope text NOT NULL,
    fencing_token bigint NOT NULL,
    updated_at timestamptz NOT NULL,
    PRIMARY KEY (store_name, cluster_id, scope)
);

COMMIT;
