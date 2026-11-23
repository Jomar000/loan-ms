import { expect, it } from 'vitest'
import {
    paymentRequestFingerprint,
    planDatedPayments,
    type TPaymentRecord,
} from '../../src/services/paymentReceipt.js'

const receipt: TPaymentRecord = {
    publicId: '019936e2-b837-7000-8000-000000000100',
    paymentNumber: '__TEST-RECEIPT',
    borrowerPublicId: '019936e2-b837-7000-8000-000000000001',
    loanPublicId: '019936e2-b837-7000-8000-000000000002',
    allocations: Array.from({ length: 6 }, (_, index) => ({
        allocatedAmountMinor: 20_000,
        amountDueMinor: 20_000,
        amountPaidMinor: 20_000,
        dueDate: `2026-11-${15 + index}`,
        installmentNumber: index + 1,
        loanInstallmentPublicId: `019936e2-b837-7000-8000-00000000020${index}`,
        status: 'PAID',
    })),
    amountAllocatedMinor: 120_000,
    amountReceivedMinor: 120_000,
    unallocatedMinor: 0,
    actualOutstandingBalanceAfterPaymentMinor: 0,
    completedInstallmentsAfterPayment: 6,
    remainingInstallmentsAfterPayment: 0,
    partialPaymentCreditAfterPaymentMinor: 0,
    paymentDate: '2026-11-25',
    paymentMethod: 'CASH',
    paymentTypeSnapshot: 'DAILY',
    referenceNumber: '__TEST-RECEIPT',
    notes: null,
    status: 'POSTED',
}
const installments = receipt.allocations.map((item) => ({
    publicId: item.loanInstallmentPublicId,
    amountDueMinor: item.amountDueMinor,
    amountPaidMinor: 0,
}))

it('plans six real dated payments with unique identities and conserved money and principal/interest', () => {
    const rows = planDatedPayments(receipt, installments, 100_000)
    expect(new Set(rows.map((item) => item.payment.publicId)).size).toBe(6)
    expect(
        rows.every((item) => item.payment.publicId !== receipt.publicId),
    ).toBe(true)
    expect(
        rows.map((item) =>
            item.payment.allocations.map((allocation) => allocation.dueDate),
        ),
    ).toEqual(receipt.allocations.map((allocation) => [allocation.dueDate]))
    expect(rows.map((item) => item.payment.amountReceivedMinor)).toEqual(
        Array(6).fill(20_000),
    )
    expect(
        rows.map(
            (item) => item.payment.actualOutstandingBalanceAfterPaymentMinor,
        ),
    ).toEqual([
        100_000,
        80_000,
        60_000,
        40_000,
        20_000,
        0,
    ])
    expect(
        rows.map((item) => item.payment.completedInstallmentsAfterPayment),
    ).toEqual([
        1,
        2,
        3,
        4,
        5,
        6,
    ])
    expect(rows.reduce((total, item) => total + item.principalMinor, 0)).toBe(
        100_000,
    )
    expect(rows.reduce((total, item) => total + item.interestMinor, 0)).toBe(
        20_000,
    )
    expect(
        rows.every((item) => item.payment.paymentDate === receipt.paymentDate),
    ).toBe(true)
})

it('keeps an ordinary single-date payment as the same record', () => {
    const single = {
        ...receipt,
        allocations: [receipt.allocations[0]!],
        amountAllocatedMinor: 20_000,
        amountReceivedMinor: 20_000,
    }
    expect(planDatedPayments(single, installments, 20_000)).toEqual([
        { payment: single, principalMinor: 20_000, interestMinor: 0 },
    ])
})

it('binds a receipt retry to its payload while treating covered-date order as equivalent', async () => {
    const input = {
        amountReceivedMinor: 120_000,
        loanPublicId: receipt.loanPublicId,
        paymentDate: receipt.paymentDate,
        paymentMethod: 'CASH' as const,
        coveredDates: [
            '2026-11-15',
            '2026-11-20',
        ],
        idempotencyKey: '019936e2-b837-7000-8000-000000000999',
    }
    const hash = await paymentRequestFingerprint(input)
    expect(
        await paymentRequestFingerprint({
            ...input,
            coveredDates: [...input.coveredDates].reverse(),
        }),
    ).toBe(hash)
    expect(
        await paymentRequestFingerprint({
            ...input,
            amountReceivedMinor: 20_000,
        }),
    ).not.toBe(hash)
    expect(
        await paymentRequestFingerprint({
            ...input,
            paymentDate: '2026-11-26',
        }),
    ).not.toBe(hash)
})
