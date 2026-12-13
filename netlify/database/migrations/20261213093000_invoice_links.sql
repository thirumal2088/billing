CREATE TABLE IF NOT EXISTS wa_invoice_links(hash text PRIMARY KEY, pdf bytea NOT NULL, expires timestamptz NOT NULL);
