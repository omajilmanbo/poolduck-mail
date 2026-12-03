BEGIN;

-- Keep the original preference, including legacy spellings, for the lifetime
-- of the opt-out. All three eligibility checks use the same indexed key.
CREATE FUNCTION bulk_mail_address_key(value TEXT) RETURNS TEXT
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
    SELECT lower(regexp_replace(value, '^[[:space:]]+|[[:space:]]+$', '', 'g'));
$$;
CREATE INDEX bulk_mail_opt_out_address_key_idx
    ON bulk_mail_opt_outs (tenant_id, bulk_mail_address_key(email));

CREATE FUNCTION capture_normalized_bulk_mail_opt_out() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    PERFORM latch_bulk_mail_eligibility_loss(NEW.tenant_id, 'address_opted_out',
        p_email => bulk_mail_address_key(NEW.email));
    RETURN NULL;
END;
$$;
DROP TRIGGER capture_bulk_opt_out ON bulk_mail_opt_outs;
CREATE TRIGGER capture_bulk_opt_out AFTER INSERT OR UPDATE OF tenant_id, email ON bulk_mail_opt_outs
    FOR EACH ROW EXECUTE FUNCTION capture_normalized_bulk_mail_opt_out();

-- A pending batch can predate the migration. Preserve its stop even when a
-- legacy preference is subsequently removed before the next worker visit.
DO $$
DECLARE preference RECORD;
BEGIN
    FOR preference IN
        SELECT DISTINCT tenant_id, bulk_mail_address_key(email) AS email_key
        FROM bulk_mail_opt_outs WHERE email <> bulk_mail_address_key(email)
    LOOP
        PERFORM latch_bulk_mail_eligibility_loss(preference.tenant_id, 'address_opted_out',
            p_email => preference.email_key);
    END LOOP;
END;
$$;

COMMIT;
