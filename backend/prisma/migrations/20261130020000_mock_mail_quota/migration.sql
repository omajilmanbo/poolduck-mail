ALTER TABLE bulk_mail_attempts ADD COLUMN quota_reserved_at TIMESTAMP(3);
CREATE INDEX bulk_mail_attempts_quota_reserved_at_idx ON bulk_mail_attempts(quota_reserved_at);

-- Shared synthetic budgets for isolated mock workers only; these are not OCI limits.
CREATE TABLE mock_mail_quotas (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    requests_per_minute INTEGER NOT NULL CHECK (requests_per_minute >= 0),
    addresses_per_minute INTEGER NOT NULL CHECK (addresses_per_minute >= 0),
    addresses_per_day INTEGER NOT NULL CHECK (addresses_per_day >= 0)
);
INSERT INTO mock_mail_quotas VALUES (1, 60000, 3000000, 144000000);
