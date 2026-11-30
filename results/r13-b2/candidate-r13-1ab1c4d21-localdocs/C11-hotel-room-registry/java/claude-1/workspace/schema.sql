-- Projection target for revenue analysts (read-only for them; written only by Dex Attribute Store sync).
CREATE TABLE public.room_states (
    hotel_code           text NOT NULL,
    room_number          text NOT NULL,
    registration_number  text,
    status               text,
    rate_class           text,
    housekeeping_notes   text,
    last_cleaned_at      timestamptz,
    key_card_status      text,
    key_card_setup_id    text,
    lock_id              text,
    encoder_profile      text,
    PRIMARY KEY (hotel_code, room_number)
);
CREATE TABLE IF NOT EXISTS dexzd_attribute_sync_fencing (
    store_name text NOT NULL, cluster_id text NOT NULL, scope text NOT NULL,
    fencing_token bigint NOT NULL, updated_at timestamptz NOT NULL,
    PRIMARY KEY (store_name, cluster_id, scope));
-- GRANT SELECT, INSERT, UPDATE ON public.room_states, dexzd_attribute_sync_fencing TO <dex server role>;
-- GRANT SELECT ON public.room_states TO <analyst role>;
