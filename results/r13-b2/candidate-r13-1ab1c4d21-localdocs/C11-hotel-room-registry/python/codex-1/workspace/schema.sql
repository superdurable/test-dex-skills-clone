BEGIN;

CREATE TABLE public.room_states (
    flow_id text PRIMARY KEY,
    room_state jsonb DEFAULT '{}'::jsonb NOT NULL,
    hotel_code text GENERATED ALWAYS AS (room_state->>'hotel_code') STORED,
    room_number text GENERATED ALWAYS AS (room_state->>'room_number') STORED,
    status text GENERATED ALWAYS AS (room_state->>'status') STORED,
    rate_class text GENERATED ALWAYS AS (room_state->>'rate_class') STORED,
    housekeeping_notes text GENERATED ALWAYS AS (room_state->>'housekeeping_notes') STORED,
    last_cleaned_at text GENERATED ALWAYS AS (room_state->>'last_cleaned_at') STORED,
    registration_number text GENERATED ALWAYS AS (room_state->>'registration_number') STORED,
    revision bigint GENERATED ALWAYS AS ((room_state->>'revision')::bigint) STORED,
    key_card_setup jsonb GENERATED ALWAYS AS (NULLIF(room_state->'key_card_setup', 'null'::jsonb)) STORED,
    UNIQUE (hotel_code, room_number)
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
