BEGIN;

CREATE TABLE public.room_states (
    flow_id text PRIMARY KEY,
    state jsonb NOT NULL DEFAULT '{}'::jsonb,
    hotel_code text GENERATED ALWAYS AS (state->>'hotelCode') STORED,
    room_number text GENERATED ALWAYS AS (state->>'roomNumber') STORED,
    status text GENERATED ALWAYS AS (state->>'status') STORED,
    rate_class text GENERATED ALWAYS AS (state->>'rateClass') STORED,
    housekeeping_notes text GENERATED ALWAYS AS (state->>'housekeepingNotes') STORED,
    last_cleaned_at text GENERATED ALWAYS AS (state->>'lastCleanedAt') STORED,
    registration_number text GENERATED ALWAYS AS (state->>'registrationNumber') STORED,
    key_card_setup jsonb GENERATED ALWAYS AS (NULLIF(state->'keyCardSetup', 'null'::jsonb)) STORED,
    revision bigint GENERATED ALWAYS AS ((state->>'revision')::bigint) STORED,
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
