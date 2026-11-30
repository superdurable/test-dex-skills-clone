BEGIN;

CREATE TABLE IF NOT EXISTS public.room_states (
    hotel_code text NOT NULL,
    room_number text NOT NULL,
    room_state jsonb NOT NULL DEFAULT '{}'::jsonb,
    revision bigint GENERATED ALWAYS AS ((room_state ->> 'revision')::bigint) STORED,
    status text GENERATED ALWAYS AS (room_state ->> 'status') STORED,
    rate_class text GENERATED ALWAYS AS (room_state ->> 'rate_class') STORED,
    housekeeping_notes text GENERATED ALWAYS AS (room_state ->> 'housekeeping_notes') STORED,
    last_cleaned_at text GENERATED ALWAYS AS (room_state ->> 'last_cleaned_at') STORED,
    registration_number text GENERATED ALWAYS AS (room_state ->> 'registration_number') STORED,
    key_cards jsonb GENERATED ALWAYS AS (NULLIF(room_state -> 'key_cards', 'null'::jsonb)) STORED,
    PRIMARY KEY (hotel_code, room_number)
);

CREATE TABLE IF NOT EXISTS public.dexzd_attribute_sync_fencing (
    store_name text NOT NULL,
    cluster_id text NOT NULL,
    scope text NOT NULL,
    fencing_token bigint NOT NULL,
    updated_at timestamptz NOT NULL,
    PRIMARY KEY (store_name, cluster_id, scope)
);

COMMIT;
