BEGIN;

CREATE TABLE public.room_states (
    flow_id text PRIMARY KEY,
    room jsonb,
    hotel_code text GENERATED ALWAYS AS (room ->> 'hotel_code') STORED,
    room_number text GENERATED ALWAYS AS (room ->> 'room_number') STORED,
    status text GENERATED ALWAYS AS (room ->> 'status') STORED,
    rate_class text GENERATED ALWAYS AS (room ->> 'rate_class') STORED,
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
