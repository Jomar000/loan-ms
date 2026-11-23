-- Preserve unknown provenance for existing PASS records.
ALTER TABLE loan_collection_pass
ADD COLUMN source text NOT NULL DEFAULT 'LEGACY'
CONSTRAINT loan_collection_pass_check_source CHECK(source IN ('LEGACY', 'MANUAL', 'PAYMENT'));
--> statement-breakpoint
-- Recover explicit manual PASS provenance only where an immutable audit proves it.
UPDATE loan_collection_pass
SET source = 'MANUAL'
WHERE source = 'LEGACY'
  AND EXISTS (
      SELECT 1 FROM audit_trail AS audit, json_each(audit.records) AS record
      WHERE audit.organization_id = loan_collection_pass.organization_id
        AND audit.component = 'payment' AND audit.action = 'create'
        AND audit.description = 'Loan collection passed'
        AND json_extract(record.value, '$.table') = 'loan_collection_pass'
        AND json_extract(record.value, '$.id') = loan_collection_pass.public_id
  );
--> statement-breakpoint
-- Restore contractual daily dates, including rows moved by the old PASS logic.
-- Payment allocations retain their installment identities and monetary values.
WITH original_schedule AS (
    SELECT installment.organization_id,
           installment.id,
           date(loan.first_payment_date, printf('+%d days', installment.installment_number - 1)) AS original_due_date
    FROM loan_installment AS installment
    INNER JOIN loan ON loan.organization_id = installment.organization_id AND loan.id = installment.loan_id
    WHERE installment.payment_frequency = 'DAILY' AND loan.payment_frequency = 'DAILY'
)
UPDATE loan_installment
SET due_date = original_schedule.original_due_date,
    period_start = original_schedule.original_due_date,
    period_end = original_schedule.original_due_date
FROM original_schedule
WHERE loan_installment.organization_id = original_schedule.organization_id
  AND loan_installment.id = original_schedule.id
  AND (loan_installment.due_date <> original_schedule.original_due_date
       OR loan_installment.period_start <> original_schedule.original_due_date
       OR loan_installment.period_end <> original_schedule.original_due_date);
--> statement-breakpoint
UPDATE loan
SET expected_completion_date = (
    SELECT installment.due_date
    FROM loan_installment AS installment
    WHERE installment.organization_id = loan.organization_id AND installment.loan_id = loan.id
    ORDER BY installment.installment_number DESC
    LIMIT 1
)
WHERE payment_frequency = 'DAILY'
  AND EXISTS (
      SELECT 1 FROM loan_installment AS installment
      WHERE installment.organization_id = loan.organization_id AND installment.loan_id = loan.id
  );
