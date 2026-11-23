import { describe, expect, it } from 'vitest'

import {
    classifyBorrowerPaymentTag,
    countMissedInstallments,
} from '../../src/services/borrowerPaymentTag.js'
import { defaultBorrowerTagPolicy } from '../../src/services/systemSettings.js'

describe('Borrower payment tag policy', () => {
    it('excludes an explicit daily PASS until it receives a partial payment', () => {
        const schedule = [
            {
                amountDueMinor: 100,
                amountPaidMinor: 0,
                dueDate: '2026-11-01',
                manualPass: 1,
                status: 'UPCOMING',
            },
        ]
        expect(countMissedInstallments(schedule, '2026-11-04', 'DAILY')).toBe(0)
        expect(countMissedInstallments(schedule, '2026-11-04', 'WEEKLY')).toBe(
            1,
        )
        schedule[0]!.amountPaidMinor = 40
        expect(countMissedInstallments(schedule, '2026-11-04', 'DAILY')).toBe(1)
    })

    it('does not count PASS as missed, but restores overdue when the later payment is reversed', () => {
        const schedule = [
            {
                amountDueMinor: 100,
                amountPaidMinor: 0,
                dueDate: '2026-11-01',
                status: 'UPCOMING',
            },
            {
                amountDueMinor: 100,
                amountPaidMinor: 100,
                dueDate: '2026-11-02',
                status: 'PAID',
            },
        ]
        expect(countMissedInstallments(schedule, '2026-11-04', 'DAILY')).toBe(0)
        expect(countMissedInstallments(schedule, '2026-11-04', 'WEEKLY')).toBe(
            1,
        )
        schedule[0]!.amountPaidMinor = 40
        expect(countMissedInstallments(schedule, '2026-11-04', 'DAILY')).toBe(1)
        schedule[1]!.amountPaidMinor = 0
        schedule[1]!.status = 'UPCOMING'
        expect(countMissedInstallments(schedule, '2026-11-04', 'DAILY')).toBe(2)
    })

    it.each([
        [
            0,
            'GOOD_PAYER',
        ],
        [
            2,
            'GOOD_PAYER',
        ],
        [
            3,
            'BAD_PAYER',
        ],
        [
            6,
            'BAD_PAYER',
        ],
        [
            7,
            'SCAMMER',
        ],
    ] as const)(
        'classifies %i missed installments at the default boundary',
        (missed, expected) => {
            for (const paymentFrequency of [
                'DAILY',
                'WEEKLY',
                'MONTHLY',
            ] as const) {
                expect(
                    classifyBorrowerPaymentTag(
                        missed,
                        paymentFrequency,
                        defaultBorrowerTagPolicy,
                    ),
                ).toBe(expected)
            }
        },
    )

    it('counts only overdue unpaid scheduled installments', () => {
        expect(
            countMissedInstallments(
                [
                    {
                        amountDueMinor: 100,
                        amountPaidMinor: 0,
                        dueDate: '2026-10-01',
                        status: 'OVERDUE',
                    },
                    {
                        amountDueMinor: 100,
                        amountPaidMinor: 100,
                        dueDate: '2026-10-01',
                        status: 'PAID',
                    },
                    {
                        amountDueMinor: 100,
                        amountPaidMinor: 0,
                        dueDate: '2026-10-01',
                        status: 'WAIVED',
                    },
                    {
                        amountDueMinor: 100,
                        amountPaidMinor: 0,
                        dueDate: '2026-10-02',
                        status: 'UPCOMING',
                    },
                ],
                '2026-10-02',
            ),
        ).toBe(1)
    })
})
