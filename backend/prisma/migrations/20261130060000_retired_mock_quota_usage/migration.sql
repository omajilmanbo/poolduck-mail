BEGIN;

-- A completed cleanup retains only shared consumption for the current UTC day.
-- No tenant, batch, job, address, attempt or message identifier is stored.
CREATE TABLE mock_mail_retired_usage (
    minute_utc timestamp(0) PRIMARY KEY,
    requests bigint NOT NULL CHECK (requests > 0),
    addresses bigint NOT NULL CHECK (addresses >= 0)
);

CREATE FUNCTION carry_retired_mock_usage(bucket timestamp, request_count bigint, address_count bigint)
RETURNS void LANGUAGE sql AS $$
    INSERT INTO mock_mail_retired_usage (minute_utc, requests, addresses)
    VALUES (bucket, request_count, address_count)
    ON CONFLICT (minute_utc) DO UPDATE SET
        requests = mock_mail_retired_usage.requests + EXCLUDED.requests,
        addresses = mock_mail_retired_usage.addresses + EXCLUDED.addresses
$$;

-- Transition tables contain only rows actually deleted. Carrying usage and
-- removing the original reservations commit together, including FK cascades.
CREATE FUNCTION carry_deleted_mock_attempts() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    today timestamp := date_trunc('day', statement_timestamp() AT TIME ZONE 'UTC');
BEGIN
    DELETE FROM mock_mail_retired_usage WHERE minute_utc < today;
    IF TG_TABLE_NAME = 'bulk_mail_attempts' THEN
        PERFORM carry_retired_mock_usage(date_trunc('minute', quota_reserved_at), count(*), sum(target_count))
        FROM removed WHERE quota_reserved_at >= today
        GROUP BY date_trunc('minute', quota_reserved_at) ORDER BY date_trunc('minute', quota_reserved_at);
    ELSE
        PERFORM carry_retired_mock_usage(date_trunc('minute', provider_invoked_at), count(*), count(*))
        FROM removed WHERE rfc_message_id IS NULL AND provider_invoked_at >= today
        GROUP BY date_trunc('minute', provider_invoked_at) ORDER BY date_trunc('minute', provider_invoked_at);
    END IF;
    RETURN NULL;
END;
$$;

CREATE TRIGGER carry_bulk_mock_usage AFTER DELETE ON bulk_mail_attempts
    REFERENCING OLD TABLE AS removed FOR EACH STATEMENT EXECUTE FUNCTION carry_deleted_mock_attempts();
CREATE TRIGGER carry_scan_mock_usage AFTER DELETE ON mail_delivery_attempts
    REFERENCING OLD TABLE AS removed FOR EACH STATEMENT EXECUTE FUNCTION carry_deleted_mock_attempts();

COMMIT;
