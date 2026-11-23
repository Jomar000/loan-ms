import { sql } from 'drizzle-orm'

export type TCollectionStatus =
    'OVERDUE' | 'PAID' | 'PARTIAL' | 'PASS' | 'UPCOMING' | 'WAIVED'

export const manualPassPredicate = `EXISTS (
    SELECT 1 FROM loan_collection_pass AS manual_pass
    WHERE manual_pass.organization_id = loan_installment.organization_id
      AND manual_pass.loan_id = loan_installment.loan_id
      AND manual_pass.loan_installment_id = loan_installment.id
      AND manual_pass.source = 'MANUAL'
)`

// Correlate every schedule lookup by tenant and loan. PASS is a live status:
// reversing the later payment makes an automatically skipped installment overdue
// again. An explicit manual PASS remains until the installment is paid.
export const passInstallmentPredicate = `(
    loan_installment.payment_frequency = 'DAILY'
    AND loan_installment.amount_paid_minor = 0
    AND loan_installment.status <> 'WAIVED'
    AND (
      ${manualPassPredicate}
      OR (
       loan_installment.due_date < strftime('%Y-%m-%d', 'now', '+8 hours')
       AND EXISTS (
        SELECT 1 FROM loan_installment AS later_installment
        WHERE later_installment.organization_id = loan_installment.organization_id
          AND later_installment.loan_id = loan_installment.loan_id
          AND later_installment.due_date > loan_installment.due_date
          AND later_installment.amount_paid_minor > 0
       )
      )
    )
)`

export function installmentStatusSql() {
    return sql<TCollectionStatus>`CASE
        WHEN loan_installment.status = 'WAIVED' THEN 'WAIVED'
        WHEN loan_installment.amount_paid_minor >= loan_installment.amount_due_minor THEN 'PAID'
        WHEN loan_installment.amount_paid_minor > 0 THEN 'PARTIAL'
        WHEN ${sql.raw(passInstallmentPredicate)} THEN 'PASS'
        WHEN loan_installment.due_date < strftime('%Y-%m-%d', 'now', '+8 hours') THEN 'OVERDUE'
        ELSE 'UPCOMING' END`
}

export function isPassedInstallment(
    installment: {
        amountPaidMinor: number
        dueDate: string
        manualPass?: number
        status: string
    },
    schedule: { amountPaidMinor: number; dueDate: string }[],
    asOfDate: string,
    paymentFrequency = 'DAILY',
) {
    return (
        paymentFrequency === 'DAILY' &&
        installment.amountPaidMinor === 0 &&
        installment.status !== 'WAIVED' &&
        (installment.manualPass === 1 ||
            (installment.dueDate < asOfDate &&
                schedule.some(
                    (later) =>
                        later.dueDate > installment.dueDate &&
                        later.amountPaidMinor > 0,
                )))
    )
}
