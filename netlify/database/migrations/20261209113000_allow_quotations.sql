ALTER TABLE bills DROP CONSTRAINT bills_type_check;
ALTER TABLE bills ADD CONSTRAINT bills_type_check CHECK (type IN ('order', 'direct', 'quotation'));
