import { describe, expect, it } from 'vitest'

import { formatPeriodCovered } from './formatPeriodCovered'

const allocation = (dueDate: string, installmentNumber: number) => ({
    allocatedAmountMinor: 10_000,
    amountDueMinor: 10_000,
    amountPaidMinor: 10_000,
    dueDate,
    installmentNumber,
    loanInstallmentPublicId: `installment-${installmentNumber}`,
    status: 'PAID' as const,
})

describe('payment period covered formatting', () => {
    it('shows one installment number when a single installment is covered', () => {
        expect(formatPeriodCovered([allocation('2026-10-04', 1)])).toBe(
            '10/04/2026 (ins. 1)',
        )
    })

    it('shows every covered date and installment number', () => {
        expect(
            formatPeriodCovered([
                allocation('2026-10-04', 11),
                allocation('2026-10-05', 13),
                allocation('2026-10-06', 15),
            ]),
        ).toBe(
            '10/04/2026 (ins. 11), 10/05/2026 (ins. 13), 10/06/2026 (ins. 15)',
        )
    })

    it('keeps skipped dates out of the covered dates and sorts chronologically', () => {
        const allocations = [
            allocation('2026-11-20', 17),
            allocation('2026-11-16', 13),
            allocation('2026-11-20', 16),
        ]

        expect(formatPeriodCovered(allocations)).toBe(
            '11/16/2026 (ins. 13), 11/20/2026 (ins. 16), 11/20/2026 (ins. 17)',
        )
        expect(allocations.map((item) => item.installmentNumber)).toEqual([
            17,
            13,
            16,
        ])
    })

    it('labels payments without installment allocations', () => {
        expect(formatPeriodCovered([])).toBe('No installment allocation')
    })
})
