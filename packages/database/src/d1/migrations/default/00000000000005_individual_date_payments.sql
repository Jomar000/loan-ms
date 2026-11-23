CREATE TABLE payment_receipt (
    organization_id text NOT NULL,
    payment_id integer NOT NULL,
    source text NOT NULL DEFAULT 'COLLECTION',
    request_fingerprint text,
    response_json text,
    CONSTRAINT payment_receipt_pk PRIMARY KEY (organization_id, payment_id),
    CONSTRAINT payment_receipt_fk_payment FOREIGN KEY (organization_id, payment_id) REFERENCES payment(organization_id, id) ON DELETE CASCADE,
    CONSTRAINT payment_receipt_check_source CHECK(source IN ('COLLECTION', 'LEGACY')),
    CONSTRAINT payment_receipt_check_fingerprint CHECK(request_fingerprint IS NULL OR (length(request_fingerprint) = 64 AND request_fingerprint NOT GLOB '*[^0-9a-f]*')),
    CONSTRAINT payment_receipt_check_response CHECK(response_json IS NULL OR (json_valid(response_json) AND json_type(response_json) = 'object')),
    CONSTRAINT payment_receipt_check_collection CHECK(source = 'LEGACY' OR (request_fingerprint IS NOT NULL AND response_json IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE payment_receipt_item (
    organization_id text NOT NULL,
    payment_id integer NOT NULL,
    receipt_payment_id integer NOT NULL,
    position integer NOT NULL,
    allocated_amount_minor integer NOT NULL,
    principal_amount_minor integer NOT NULL,
    interest_amount_minor integer NOT NULL,
    CONSTRAINT payment_receipt_item_pk PRIMARY KEY (organization_id, payment_id),
    CONSTRAINT payment_receipt_item_receipt_position_unique UNIQUE (organization_id, receipt_payment_id, position),
    CONSTRAINT payment_receipt_item_fk_payment FOREIGN KEY (organization_id, payment_id) REFERENCES payment(organization_id, id) ON DELETE CASCADE,
    CONSTRAINT payment_receipt_item_fk_receipt FOREIGN KEY (organization_id, receipt_payment_id) REFERENCES payment_receipt(organization_id, payment_id) ON DELETE CASCADE,
    CONSTRAINT payment_receipt_item_check_amounts CHECK(allocated_amount_minor > 0 AND principal_amount_minor >= 0 AND interest_amount_minor >= 0 AND principal_amount_minor + interest_amount_minor = allocated_amount_minor),
    CONSTRAINT payment_receipt_item_check_position CHECK(position > 0 AND payment_id <> receipt_payment_id)
);
--> statement-breakpoint
-- Materialize each historical covered date once. Original receipts, allocations,
-- cash transactions, fund transactions, and audit records remain unchanged.
CREATE TABLE __dated_payment_split AS
WITH grouped AS (
    SELECT original.organization_id, original.id AS receipt_id, installment.due_date,
           SUM(allocation.allocated_amount_minor) AS allocated_minor,
           SUM(CASE WHEN allocation.amount_paid_before_minor + allocation.allocated_amount_minor >= installment.amount_due_minor
                         AND allocation.amount_paid_before_minor < installment.amount_due_minor THEN 1 ELSE 0 END) AS completed_delta,
           SUM(CASE WHEN allocation.amount_paid_before_minor + allocation.allocated_amount_minor < installment.amount_due_minor
                    THEN allocation.amount_paid_before_minor + allocation.allocated_amount_minor ELSE 0 END
               - CASE WHEN allocation.amount_paid_before_minor < installment.amount_due_minor THEN allocation.amount_paid_before_minor ELSE 0 END) AS partial_delta
    FROM payment AS original
    JOIN payment_allocation AS allocation ON allocation.organization_id = original.organization_id AND allocation.payment_id = original.id
    JOIN loan_installment AS installment ON installment.organization_id = allocation.organization_id AND installment.id = allocation.loan_installment_id
    WHERE NOT EXISTS (SELECT 1 FROM payment_receipt_item AS item WHERE item.organization_id = original.organization_id AND item.receipt_payment_id = original.id)
    GROUP BY original.organization_id, original.id, installment.due_date
), dated AS (
    SELECT *, ROW_NUMBER() OVER (PARTITION BY organization_id, receipt_id ORDER BY due_date) AS position,
           COUNT(*) OVER (PARTITION BY organization_id, receipt_id) AS date_count,
           COALESCE(SUM(allocated_minor) OVER (PARTITION BY organization_id, receipt_id ORDER BY due_date ROWS BETWEEN 1 FOLLOWING AND UNBOUNDED FOLLOWING), 0) AS future_allocated_minor,
           COALESCE(SUM(completed_delta) OVER (PARTITION BY organization_id, receipt_id ORDER BY due_date ROWS BETWEEN 1 FOLLOWING AND UNBOUNDED FOLLOWING), 0) AS future_completed,
           COALESCE(SUM(partial_delta) OVER (PARTITION BY organization_id, receipt_id ORDER BY due_date ROWS BETWEEN 1 FOLLOWING AND UNBOUNDED FOLLOWING), 0) AS future_partial
    FROM grouped
)
SELECT dated.*,
       printf('%08x', original.created_at >> 16) || '-' || printf('%04x', original.created_at & 65535)
       || '-7' || substr(lower(hex(randomblob(2))), 2, 3)
       || '-8' || substr(lower(hex(randomblob(2))), 2, 3) || '-' || lower(hex(randomblob(6))) AS child_public_id,
       COALESCE((SELECT SUM(capital.amount_minor) FROM capital_transaction AS capital
                 WHERE capital.organization_id = original.organization_id AND capital.payment_id = original.id
                   AND capital.transaction_type = 'PRINCIPAL_COLLECTION' AND capital.direction = 'IN'), 0) AS original_principal_minor
FROM dated
JOIN payment AS original ON original.organization_id = dated.organization_id AND original.id = dated.receipt_id
WHERE dated.date_count > 1;
--> statement-breakpoint
-- Refuse to guess missing historical money or principal/interest attribution.
CREATE TABLE __dated_payment_guard (valid integer NOT NULL CHECK(valid = 1));
--> statement-breakpoint
INSERT INTO __dated_payment_guard (valid)
SELECT CASE WHEN EXISTS (
    SELECT 1 FROM payment AS original
    WHERE EXISTS (SELECT 1 FROM __dated_payment_split AS split WHERE split.organization_id = original.organization_id AND split.receipt_id = original.id)
      AND (original.amount_allocated_minor <> (SELECT SUM(split.allocated_minor) FROM __dated_payment_split AS split WHERE split.organization_id = original.organization_id AND split.receipt_id = original.id)
           OR original.amount_allocated_minor <> COALESCE((SELECT SUM(capital.amount_minor) FROM capital_transaction AS capital
               WHERE capital.organization_id = original.organization_id AND capital.payment_id = original.id
                 AND capital.transaction_type IN ('PRINCIPAL_COLLECTION', 'INTEREST_COLLECTION') AND capital.direction = 'IN'), 0))
) THEN 0 ELSE 1 END;
--> statement-breakpoint
INSERT INTO payment_receipt (organization_id, payment_id, source)
SELECT DISTINCT organization_id, receipt_id, 'LEGACY' FROM __dated_payment_split;
--> statement-breakpoint
INSERT INTO payment (
    public_id, organization_id, payment_number, borrower_id, loan_id,
    amount_received_minor, amount_allocated_minor, unallocated_minor,
    payment_type_snapshot, payment_date, payment_method, reference_number, notes,
    partial_payment_credit_after_payment_minor, completed_installments_after_payment,
    remaining_installments_after_payment, actual_outstanding_balance_after_payment_minor,
    status, created_by_user_id, created_at, reversed_by_user_id, reversed_at, reversal_reason
)
SELECT split.child_public_id, original.organization_id, 'PAY-' || split.child_public_id, original.borrower_id, original.loan_id,
       split.allocated_minor + CASE WHEN split.position = split.date_count THEN original.unallocated_minor ELSE 0 END,
       split.allocated_minor, CASE WHEN split.position = split.date_count THEN original.unallocated_minor ELSE 0 END,
       original.payment_type_snapshot, original.payment_date, original.payment_method,
       CASE WHEN original.payment_method = 'CASH' THEN 'PAY-' || split.child_public_id ELSE original.reference_number END, original.notes,
       original.partial_payment_credit_after_payment_minor - split.future_partial,
       original.completed_installments_after_payment - split.future_completed,
       original.remaining_installments_after_payment + split.future_completed,
       original.actual_outstanding_balance_after_payment_minor + split.future_allocated_minor,
       original.status, original.created_by_user_id, original.created_at,
       original.reversed_by_user_id, original.reversed_at, original.reversal_reason
FROM __dated_payment_split AS split
JOIN payment AS original ON original.organization_id = split.organization_id AND original.id = split.receipt_id
ORDER BY split.receipt_id, split.position;
--> statement-breakpoint
INSERT INTO payment_receipt_item (
    organization_id, payment_id, receipt_payment_id, position,
    allocated_amount_minor, principal_amount_minor, interest_amount_minor
)
SELECT split.organization_id, child.id, split.receipt_id, split.position, split.allocated_minor,
       MAX(0, MIN(split.allocated_minor, split.original_principal_minor - (original.amount_allocated_minor - split.future_allocated_minor - split.allocated_minor))),
       split.allocated_minor - MAX(0, MIN(split.allocated_minor, split.original_principal_minor - (original.amount_allocated_minor - split.future_allocated_minor - split.allocated_minor)))
FROM __dated_payment_split AS split
JOIN payment AS original ON original.organization_id = split.organization_id AND original.id = split.receipt_id
JOIN payment AS child ON child.organization_id = split.organization_id AND child.public_id = split.child_public_id;
--> statement-breakpoint
INSERT INTO payment_allocation (
    organization_id, payment_id, loan_installment_id, allocated_amount_minor,
    amount_paid_before_minor, status_before, paid_at_before, created_at, reversed_by_user_id, reversed_at
)
SELECT original.organization_id, child.id, original.loan_installment_id, original.allocated_amount_minor,
       original.amount_paid_before_minor, original.status_before, original.paid_at_before,
       original.created_at, original.reversed_by_user_id, original.reversed_at
FROM payment_allocation AS original
JOIN loan_installment AS installment ON installment.organization_id = original.organization_id AND installment.id = original.loan_installment_id
JOIN __dated_payment_split AS split ON split.organization_id = original.organization_id AND split.receipt_id = original.payment_id AND split.due_date = installment.due_date
JOIN payment AS child ON child.organization_id = split.organization_id AND child.public_id = split.child_public_id
ORDER BY original.id;
--> statement-breakpoint
DROP TABLE __dated_payment_guard;
--> statement-breakpoint
DROP TABLE __dated_payment_split;
