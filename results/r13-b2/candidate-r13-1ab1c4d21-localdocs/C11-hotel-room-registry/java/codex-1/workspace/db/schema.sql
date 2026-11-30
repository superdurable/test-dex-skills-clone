BEGIN;

CREATE TABLE public.room_states (
    flow_id text PRIMARY KEY,
    room_state jsonb NOT NULL DEFAULT '{}'::jsonb,
    hotel_code text GENERATED ALWAYS AS (room_state ->> 'hotelCode') STORED,
    room_number text GENERATED ALWAYS AS (room_state ->> 'roomNumber') STORED,
    registration_number text GENERATED ALWAYS AS (room_state ->> 'registrationNumber') STORED,
    status text GENERATED ALWAYS AS (room_state ->> 'status') STORED,
    rate_class text GENERATED ALWAYS AS (room_state ->> 'rateClass') STORED,
    housekeeping_notes text GENERATED ALWAYS AS (room_state ->> 'housekeepingNotes') STORED,
    last_cleaned_at text GENERATED ALWAYS AS (room_state ->> 'lastCleanedAt') STORED,
    key_card_setup jsonb GENERATED ALWAYS AS (NULLIF(room_state -> 'keyCardSetup', 'null'::jsonb)) STORED,
    revision bigint GENERATED ALWAYS AS ((room_state ->> 'revision')::bigint) STORED,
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

REVOKE ALL ON public.room_states, public.dexzd_attribute_sync_fencing FROM PUBLIC;

COMMIT;
