import type * as paymentValidator from '@loanms/validator/backoffice/payment'
import { v7 as uuidv7 } from 'uuid'
import type { z } from 'zod'

export type TPaymentRecord = z.output<
    typeof paymentValidator.paymentRecordSchema
>
export type TPaymentReceipt = TPaymentRecord & { payments: TPaymentRecord[] }
export type TDatedPayment = {
    payment: TPaymentRecord
    principalMinor: number
    interestMinor: number
}

// Receipt rows preserve the original financial event; only dated payments appear
// in collection history and in the overlapping-allocation reversal guard.
export const individualPaymentPredicate = `NOT EXISTS (
    SELECT 1 FROM payment_receipt_item AS receipt_item
    WHERE receipt_item.organization_id = payment.organization_id
      AND receipt_item.receipt_payment_id = payment.id
)`

// Backfilled copies retain the ordering of their original receipt allocation.
export const paymentAllocationSequence = `COALESCE((
    SELECT original_allocation.id
    FROM payment_receipt_item AS receipt_item
    JOIN payment_allocation AS original_allocation
      ON original_allocation.organization_id = receipt_item.organization_id
     AND original_allocation.payment_id = receipt_item.receipt_payment_id
     AND original_allocation.loan_installment_id = payment_allocation.loan_installment_id
    WHERE receipt_item.organization_id = payment_allocation.organization_id
      AND receipt_item.payment_id = payment_allocation.payment_id
), payment_allocation.id)`

export async function paymentRequestFingerprint(
    input: paymentValidator.TPaymentCreateInput,
): Promise<string> {
    const encoded = new TextEncoder().encode(
        JSON.stringify({
            amountReceivedMinor: input.amountReceivedMinor,
            coveredDates: input.coveredDates?.toSorted() ?? null,
            loanPublicId: input.loanPublicId,
            notes: input.notes ?? null,
            paymentDate: input.paymentDate,
            paymentMethod: input.paymentMethod,
            referenceNumber:
                input.paymentMethod === 'CASH'
                    ? null
                    : (input.referenceNumber?.trim() ?? null),
        }),
    )
    const digest = await crypto.subtle.digest('SHA-256', encoded)
    return Array.from(new Uint8Array(digest), (byte) =>
        byte.toString(16).padStart(2, '0'),
    ).join('')
}

export function planDatedPayments(
    receipt: TPaymentRecord,
    installments: {
        publicId: string
        amountDueMinor: number
        amountPaidMinor: number
    }[],
    principalMinor: number,
): TDatedPayment[] {
    const groups = new Map<string, TPaymentRecord['allocations']>()
    for (const allocation of receipt.allocations.toSorted(
        (a, b) =>
            a.dueDate.localeCompare(b.dueDate) ||
            a.installmentNumber - b.installmentNumber,
    )) {
        const group = groups.get(allocation.dueDate)
        if (group) group.push(allocation)
        else groups.set(allocation.dueDate, [allocation])
    }
    if (groups.size <= 1)
        return [
            {
                payment: receipt,
                principalMinor,
                interestMinor: receipt.amountAllocatedMinor - principalMinor,
            },
        ]

    const paidById = new Map(
        installments.map((item) => [
            item.publicId,
            item.amountPaidMinor,
        ]),
    )
    let outstandingMinor =
        receipt.actualOutstandingBalanceAfterPaymentMinor +
        receipt.amountAllocatedMinor
    let principalRemainingMinor = principalMinor
    return Array.from(groups.values()).map((allocations, index) => {
        const amountAllocatedMinor = allocations.reduce(
            (total, item) => total + item.allocatedAmountMinor,
            0,
        )
        for (const allocation of allocations)
            paidById.set(
                allocation.loanInstallmentPublicId,
                allocation.amountPaidMinor,
            )
        outstandingMinor -= amountAllocatedMinor
        const completed = installments.filter(
            (item) => paidById.get(item.publicId)! >= item.amountDueMinor,
        ).length
        const partialMinor = installments.reduce((total, item) => {
            const paid = paidById.get(item.publicId)!
            return total + (paid < item.amountDueMinor ? paid : 0)
        }, 0)
        const unallocatedMinor =
            index === groups.size - 1 ? receipt.unallocatedMinor : 0
        const id = uuidv7()
        const principalShareMinor = Math.min(
            principalRemainingMinor,
            amountAllocatedMinor,
        )
        principalRemainingMinor -= principalShareMinor
        return {
            payment: {
                ...receipt,
                publicId: id,
                paymentNumber: `PAY-${id}`,
                referenceNumber:
                    receipt.paymentMethod === 'CASH'
                        ? `PAY-${id}`
                        : receipt.referenceNumber,
                amountAllocatedMinor,
                amountReceivedMinor: amountAllocatedMinor + unallocatedMinor,
                unallocatedMinor,
                allocations,
                actualOutstandingBalanceAfterPaymentMinor: outstandingMinor,
                completedInstallmentsAfterPayment: completed,
                remainingInstallmentsAfterPayment:
                    installments.length - completed,
                partialPaymentCreditAfterPaymentMinor: partialMinor,
            },
            principalMinor: principalShareMinor,
            interestMinor: amountAllocatedMinor - principalShareMinor,
        }
    })
}

export function individualPaymentStatements(input: {
    database: D1Database
    organizationId: string
    receipt: TPaymentReceipt
    dated: TDatedPayment[]
    fingerprint: string
    borrowerId: number
    loanId: number
    actorId: string
    now: number
}): D1PreparedStatement[] {
    const { database, organizationId, receipt } = input
    const statements = [
        database
            .prepare(
                `INSERT INTO payment_receipt (
        organization_id, payment_id, source, request_fingerprint, response_json
    ) SELECT ?, id, 'COLLECTION', ?, ? FROM payment WHERE organization_id = ? AND public_id = ?`,
            )
            .bind(
                organizationId,
                input.fingerprint,
                JSON.stringify({ success: true, data: receipt }),
                organizationId,
                receipt.publicId,
            ),
    ]
    if (input.dated.length <= 1) return statements
    for (const [
        index,
        entry,
    ] of input.dated.entries()) {
        const child = entry.payment
        statements.push(
            database
                .prepare(
                    `INSERT INTO payment (
            public_id, organization_id, payment_number, borrower_id, loan_id,
            amount_received_minor, amount_allocated_minor, unallocated_minor,
            payment_date, payment_type_snapshot, payment_method, reference_number,
            notes, partial_payment_credit_after_payment_minor, completed_installments_after_payment,
            remaining_installments_after_payment, actual_outstanding_balance_after_payment_minor,
            status, created_by_user_id, created_at
        ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'POSTED', ?, ?
          WHERE EXISTS (SELECT 1 FROM payment WHERE organization_id = ? AND public_id = ?)`,
                )
                .bind(
                    child.publicId,
                    organizationId,
                    child.paymentNumber,
                    input.borrowerId,
                    input.loanId,
                    child.amountReceivedMinor,
                    child.amountAllocatedMinor,
                    child.unallocatedMinor,
                    child.paymentDate,
                    child.paymentTypeSnapshot,
                    child.paymentMethod,
                    child.referenceNumber,
                    child.notes,
                    child.partialPaymentCreditAfterPaymentMinor,
                    child.completedInstallmentsAfterPayment,
                    child.remainingInstallmentsAfterPayment,
                    child.actualOutstandingBalanceAfterPaymentMinor,
                    input.actorId,
                    input.now,
                    organizationId,
                    receipt.publicId,
                ),
        )
        statements.push(
            database
                .prepare(
                    `INSERT INTO payment_receipt_item (
            organization_id, receipt_payment_id, payment_id, position,
            allocated_amount_minor, principal_amount_minor, interest_amount_minor
        ) SELECT ?, parent.id, child.id, ?, ?, ?, ?
          FROM payment AS parent JOIN payment AS child ON child.organization_id = parent.organization_id
          WHERE parent.organization_id = ? AND parent.public_id = ? AND child.public_id = ?`,
                )
                .bind(
                    organizationId,
                    index + 1,
                    child.amountAllocatedMinor,
                    entry.principalMinor,
                    entry.interestMinor,
                    organizationId,
                    receipt.publicId,
                    child.publicId,
                ),
        )
        statements.push(
            database
                .prepare(
                    `INSERT INTO payment_allocation (
            organization_id, payment_id, loan_installment_id, allocated_amount_minor,
            amount_paid_before_minor, status_before, paid_at_before, created_at
        ) SELECT ?, child.id, original.loan_installment_id, original.allocated_amount_minor,
                 original.amount_paid_before_minor, original.status_before, original.paid_at_before, original.created_at
          FROM payment_allocation AS original
          JOIN payment AS parent ON parent.organization_id = original.organization_id AND parent.id = original.payment_id
          JOIN payment AS child ON child.organization_id = parent.organization_id AND child.public_id = ?
          JOIN loan_installment AS installment ON installment.organization_id = original.organization_id AND installment.id = original.loan_installment_id
          WHERE parent.organization_id = ? AND parent.public_id = ? AND installment.due_date = ?
          ORDER BY original.id`,
                )
                .bind(
                    organizationId,
                    child.publicId,
                    organizationId,
                    receipt.publicId,
                    child.allocations[0]!.dueDate,
                ),
        )
    }
    return statements
}
