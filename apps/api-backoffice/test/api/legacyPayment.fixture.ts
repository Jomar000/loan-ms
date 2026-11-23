import { dbClient, dbSchema } from '@loanms/database/d1'
import { env } from 'cloudflare:workers'
import { and, asc, eq } from 'drizzle-orm'
import { v7 as uuidv7 } from 'uuid'

import { allocatePaymentFifo } from '../../src/services/loanCalculation/index.js'
import {
    TEST_OWNER_USER_ID,
    TEST_PRIMARY_ORGANIZATION_ID,
} from '../utilities.js'

/** Seed historical partial receipts; current collection endpoints reject partial payments. */
export async function seedLegacyPayment(
    loanPublicId: string,
    amountMinor: number,
) {
    const db = dbClient(env.LOANMSBOFC_D1)
    const organizationId = TEST_PRIMARY_ORGANIZATION_ID
    const [loan] = await db
        .select()
        .from(dbSchema.loan)
        .where(
            and(
                eq(dbSchema.loan.organizationId, organizationId),
                eq(dbSchema.loan.publicId, loanPublicId),
            ),
        )
    const installments = await db
        .select()
        .from(dbSchema.loanInstallment)
        .where(
            and(
                eq(dbSchema.loanInstallment.organizationId, organizationId),
                eq(dbSchema.loanInstallment.loanId, loan!.id),
            ),
        )
        .orderBy(asc(dbSchema.loanInstallment.installmentNumber))
    const allocation = allocatePaymentFifo(
        installments.map((item) => ({
            installmentNumber: item.installmentNumber,
            dueDate: item.dueDate,
            amountDueCents: item.amountDueMinor,
            amountPaidCents: item.amountPaidMinor,
        })),
        amountMinor,
    )
    const now = new Date()
    const publicId = uuidv7()
    const [payment] = await db
        .insert(dbSchema.payment)
        .values({
            organizationId,
            publicId,
            paymentNumber: `__TEST-LEGACY-${publicId}`,
            borrowerId: loan!.borrowerId,
            loanId: loan!.id,
            amountReceivedMinor: amountMinor,
            amountAllocatedMinor: allocation.amountAppliedCents,
            unallocatedMinor: allocation.unappliedAmountCents,
            paymentDate: '2026-10-11',
            paymentTypeSnapshot: loan!.paymentFrequency,
            paymentMethod: 'CASH',
            referenceNumber: `__TEST-LEGACY-${publicId}`,
            status: 'POSTED',
            createdByUserId: TEST_OWNER_USER_ID,
            partialPaymentCreditAfterPaymentMinor:
                allocation.partialPaymentCreditCents,
            completedInstallmentsAfterPayment:
                allocation.completedInstallmentCount,
            remainingInstallmentsAfterPayment:
                installments.length - allocation.completedInstallmentCount,
            actualOutstandingBalanceAfterPaymentMinor:
                allocation.actualOutstandingBalanceCents,
        })
        .returning()
    for (const entry of allocation.allocations) {
        const before = installments.find(
            (item) => item.installmentNumber === entry.installmentNumber,
        )!
        await db.insert(dbSchema.paymentAllocation).values({
            organizationId,
            paymentId: payment!.id,
            loanInstallmentId: before.id,
            allocatedAmountMinor: entry.amountAllocatedCents,
            amountPaidBeforeMinor: before.amountPaidMinor,
            statusBefore: before.status,
            paidAtBefore: before.paidAt,
        })
        await db
            .update(dbSchema.loanInstallment)
            .set({
                amountPaidMinor: entry.amountPaidAfterCents,
                status:
                    entry.amountRemainingAfterCents === 0 ? 'PAID' : 'PARTIAL',
                paidAt: now,
            })
            .where(eq(dbSchema.loanInstallment.id, before.id))
    }
    await db
        .update(dbSchema.loan)
        .set({
            totalAmountPaidMinor:
                loan!.totalAmountPaidMinor + allocation.amountAppliedCents,
            actualOutstandingBalanceMinor:
                allocation.actualOutstandingBalanceCents,
            completedInstallmentCount: allocation.completedInstallmentCount,
            partialPaymentCreditMinor: allocation.partialPaymentCreditCents,
            status:
                allocation.actualOutstandingBalanceCents === 0
                    ? 'FULLY_PAID'
                    : 'ACTIVE',
        })
        .where(eq(dbSchema.loan.id, loan!.id))
    const [cash] = await db
        .insert(dbSchema.cashTransaction)
        .values({
            organizationId,
            transactionNumber: `__TEST-CASH-${publicId}`,
            transactionType: 'PAYMENT_RECEIVED',
            direction: 'CASH_IN',
            borrowerId: loan!.borrowerId,
            loanId: loan!.id,
            paymentId: payment!.id,
            amountMinor,
            transactionAt: now,
            createdByUserId: TEST_OWNER_USER_ID,
        })
        .returning()
    const [fund] = await db
        .select()
        .from(dbSchema.companyFund)
        .where(
            and(
                eq(dbSchema.companyFund.organizationId, organizationId),
                eq(dbSchema.companyFund.isPrimary, true),
            ),
        )
    const principalMinor = Math.min(
        allocation.amountAppliedCents,
        Math.max(0, loan!.principalAmountMinor - loan!.totalAmountPaidMinor),
    )
    for (const [
        transactionType,
        amount,
    ] of [
        [
            'PRINCIPAL_COLLECTION',
            principalMinor,
        ],
        [
            'INTEREST_COLLECTION',
            allocation.amountAppliedCents - principalMinor,
        ],
    ] as const) {
        if (amount > 0)
            await db.insert(dbSchema.capitalTransaction).values({
                organizationId,
                companyFundId: fund!.id,
                transactionNumber: `__TEST-${transactionType}-${publicId}`,
                transactionType,
                direction: 'IN',
                amountMinor: amount,
                loanId: loan!.id,
                paymentId: payment!.id,
                cashTransactionId: cash!.id,
                transactionAt: now,
                createdByUserId: TEST_OWNER_USER_ID,
            })
    }
    return payment!
}
