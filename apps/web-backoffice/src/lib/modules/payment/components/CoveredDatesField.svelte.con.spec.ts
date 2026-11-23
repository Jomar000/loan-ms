import { QueryClient } from '@tanstack/svelte-query'
import { beforeEach, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-svelte'

import '../../../../app.css'
import type { CollectionItem } from '../types'
import CoveredDatesField from './CoveredDatesFieldHarness.fixture.svelte'

const mocks = vi.hoisted(() => ({
    schedule: [] as CollectionItem[],
    fetchSchedule: vi.fn<() => Promise<CollectionItem[]>>(),
}))

vi.mock('$lib/states/session', () => ({
    useSessionContext: () => ({ data: { organizationSlug: 'alpha' } }),
}))
vi.mock('../api', () => ({
    createPayment: vi.fn(),
    fetchCollectionsForBorrower: mocks.fetchSchedule,
    fetchCollectionsForDate: vi.fn(),
    fetchPayments: vi.fn(),
    passLoanInstallment: vi.fn(),
    quotePayment: vi.fn(),
    reversePayment: vi.fn(),
}))

beforeEach(() => {
    mocks.fetchSchedule
        .mockReset()
        .mockImplementation(async () => mocks.schedule)
    mocks.schedule = [
        'PAID',
        'PASS',
        'WAIVED',
        'OVERDUE',
    ].map((status, index) => ({
        amountDueMinor: 20_000,
        amountPaidMinor: status === 'PAID' ? 20_000 : 0,
        borrowerName: '__TEST-Schedule Borrower',
        borrowerPublicId: '019936e2-b837-7000-8000-000000000001',
        dueDate: `2026-11-${13 + index}`,
        installmentNumber: index + 1,
        loanInstallmentPublicId: `019936e2-b837-7000-8000-00000000020${index}`,
        loanNumber: '__TEST-LN-calendar',
        loanPublicId: '019936e2-b837-7000-8000-000000000101',
        loanStatus: 'ACTIVE',
        paymentFrequency: 'DAILY',
        remainingAmountMinor: status === 'PAID' ? 0 : 20_000,
        status: status as CollectionItem['status'],
    }))
})

it('waits for fresh PASS statuses before showing a cached schedule', async () => {
    const client = new QueryClient({
        defaultOptions: { queries: { retry: false } },
    })
    const borrowerPublicId = mocks.schedule[0]!.borrowerPublicId
    const loanPublicId = mocks.schedule[0]!.loanPublicId
    const cachedSchedule = mocks.schedule.map((item) => ({
        ...item,
        status: 'UPCOMING' as const,
    }))
    client.setQueryData(
        [
            'alpha',
            'collection',
            'borrower',
            borrowerPublicId,
        ],
        cachedSchedule,
    )
    let resolveSchedule!: (items: CollectionItem[]) => void
    mocks.fetchSchedule.mockImplementationOnce(
        () =>
            new Promise((resolve) => {
                resolveSchedule = resolve
            }),
    )
    const screen = await render(CoveredDatesField, {
        props: {
            borrowerPublicId,
            client,
            loanPublicId,
            onchange: vi.fn(),
            onUseTotal: vi.fn(),
        },
    })
    await expect.poll(() => mocks.fetchSchedule.mock.calls.length).toBe(1)
    await screen.getByLabelText('Date selection').selectOptions('dates')
    try {
        await expect
            .element(screen.getByText(/Loading installment dates/))
            .toBeVisible()
        await expect
            .element(screen.getByText(/UPCOMING.*#2/))
            .not.toBeInTheDocument()
    } finally {
        resolveSchedule(mocks.schedule)
    }
    await expect.element(screen.getByText(/PASS.*#2/)).toBeVisible()
    await expect
        .element(screen.getByRole('checkbox', { name: 'Cover 2026-11-14' }))
        .toBeEnabled()
})

it('refreshes PASS while automatic selection is active', async () => {
    const client = new QueryClient({
        defaultOptions: { queries: { retry: false } },
    })
    mocks.schedule = mocks.schedule.map((item) => ({
        ...item,
        status: 'UPCOMING',
    }))
    const screen = await render(CoveredDatesField, {
        props: {
            borrowerPublicId: mocks.schedule[0]!.borrowerPublicId,
            client,
            loanPublicId: mocks.schedule[0]!.loanPublicId,
            onchange: vi.fn(),
            onUseTotal: vi.fn(),
        },
    })
    await expect.poll(() => mocks.fetchSchedule.mock.calls.length).toBe(1)
    mocks.schedule = mocks.schedule.map((item) => ({ ...item, status: 'PASS' }))
    await client.invalidateQueries({
        queryKey: [
            'alpha',
            'collection',
        ],
    })
    expect(mocks.fetchSchedule).toHaveBeenCalledTimes(2)
    await screen.getByLabelText('Date selection').selectOptions('dates')
    await expect.element(screen.getByText(/PASS.*#2/)).toBeVisible()
})

it('shows paid, PASS, waived, and unpaid dates while allowing only payable dates', async () => {
    const onUseTotal = vi.fn()
    const screen = await render(CoveredDatesField, {
        props: {
            borrowerPublicId: mocks.schedule[0]!.borrowerPublicId,
            loanPublicId: mocks.schedule[0]!.loanPublicId,
            onchange: vi.fn(),
            onUseTotal,
        },
    })
    await screen.getByLabelText('Date selection').selectOptions('dates')

    for (const [
        date,
        status,
    ] of [
        [
            '2026-11-13',
            'PAID',
        ],
        [
            '2026-11-14',
            'PASS',
        ],
        [
            '2026-11-15',
            'WAIVED',
        ],
        [
            '2026-11-16',
            'OVERDUE',
        ],
    ]) {
        const checkbox = screen.getByRole('checkbox', { name: `Cover ${date}` })
        await expect.element(checkbox).toBeVisible()
        if (status === 'PAID' || status === 'WAIVED') {
            await expect.element(checkbox).toBeDisabled()
        } else {
            await expect.element(checkbox).toBeEnabled()
        }
    }
    await screen.getByRole('checkbox', { name: 'Cover 2026-11-14' }).click()
    await screen.getByRole('button', { name: 'Use selected total' }).click()
    expect(onUseTotal).toHaveBeenCalledWith(20_000)
})

it('selects multiple unpaid dates while keeping the complete schedule visible', async () => {
    const onUseTotal = vi.fn()
    const screen = await render(CoveredDatesField, {
        props: {
            borrowerPublicId: mocks.schedule[0]!.borrowerPublicId,
            loanPublicId: mocks.schedule[0]!.loanPublicId,
            onchange: vi.fn(),
            onUseTotal,
        },
    })
    await screen.getByLabelText('Date selection').selectOptions('dates')
    await screen.getByRole('checkbox', { name: 'Cover 2026-11-14' }).click()
    await screen.getByRole('checkbox', { name: 'Cover 2026-11-16' }).click()
    await expect
        .element(screen.getByRole('checkbox', { name: 'Cover 2026-11-13' }))
        .toBeVisible()
    await expect
        .element(screen.getByRole('checkbox', { name: 'Cover 2026-11-14' }))
        .toBeChecked()
    await expect
        .element(screen.getByRole('checkbox', { name: 'Cover 2026-11-15' }))
        .not.toBeChecked()
    await expect
        .element(screen.getByRole('checkbox', { name: 'Cover 2026-11-16' }))
        .toBeChecked()
    await screen.getByRole('button', { name: 'Use selected total' }).click()
    expect(onUseTotal).toHaveBeenCalledWith(40_000)
})

it('reloads cached statuses when date selection is reopened within five minutes', async () => {
    const client = new QueryClient({
        defaultOptions: { queries: { retry: false, staleTime: 300_000 } },
    })
    const borrowerPublicId = mocks.schedule[0]!.borrowerPublicId
    const loanPublicId = mocks.schedule[0]!.loanPublicId
    client.setQueryData(
        [
            'alpha',
            'collection',
            'borrower',
            borrowerPublicId,
        ],
        mocks.schedule,
    )
    mocks.schedule = mocks.schedule.map((item) => ({
        ...item,
        amountPaidMinor: 0,
        remainingAmountMinor: 20_000,
        status: 'OVERDUE',
    }))
    const screen = await render(CoveredDatesField, {
        props: {
            borrowerPublicId,
            client,
            loanPublicId,
            onchange: vi.fn(),
            onUseTotal: vi.fn(),
        },
    })
    await screen.getByLabelText('Date selection').selectOptions('dates')
    await expect
        .element(screen.getByRole('checkbox', { name: 'Cover 2026-11-13' }))
        .toBeEnabled()
    await expect.element(screen.getByText(/OVERDUE.*#1/)).toBeVisible()
})

it.each([
    'single',
    'dates',
])(
    'reconciles %s selection after PASS, payment, and reversal refreshes',
    async (mode) => {
        const client = new QueryClient({
            defaultOptions: { queries: { retry: false } },
        })
        const onchange = vi.fn()
        const screen = await render(CoveredDatesField, {
            props: {
                borrowerPublicId: mocks.schedule[0]!.borrowerPublicId,
                client,
                loanPublicId: mocks.schedule[0]!.loanPublicId,
                onchange,
                onUseTotal: vi.fn(),
            },
        })
        await screen.getByLabelText('Date selection').selectOptions(mode)
        const date = '2026-11-16'
        if (mode === 'single') {
            await screen
                .getByLabelText('Installment date', { exact: true })
                .fill(date)
        } else {
            await screen
                .getByRole('checkbox', { name: `Cover ${date}` })
                .click()
        }
        const selection = screen.getByRole('status', {
            name: 'Selected installment dates',
        })
        await expect
            .element(selection)
            .toHaveTextContent(JSON.stringify([date]))

        for (const status of [
            'PASS',
            'PAID',
            'OVERDUE',
        ] as const) {
            onchange.mockClear()
            mocks.schedule = mocks.schedule.map((item) =>
                item.dueDate !== date
                    ? item
                    : {
                          ...item,
                          amountPaidMinor: status === 'PAID' ? 20_000 : 0,
                          remainingAmountMinor: status === 'PAID' ? 0 : 20_000,
                          status,
                      },
            )
            await client.invalidateQueries({
                queryKey: [
                    'alpha',
                    'collection',
                ],
            })
            await expect
                .element(screen.getByText(new RegExp(`${status}.*#4`)))
                .toBeVisible()
            const checkbox = screen.getByRole('checkbox', {
                name: `Cover ${date}`,
            })
            if (status === 'PAID') {
                await expect.element(checkbox).toBeDisabled()
                await expect.element(selection).toHaveTextContent('[]')
            } else {
                if (mode === 'dates') {
                    await expect.element(checkbox).toBeEnabled()
                    if (status === 'OVERDUE') await checkbox.click()
                }
                await expect
                    .element(selection)
                    .toHaveTextContent(JSON.stringify([date]))
                await expect.element(checkbox).toBeChecked()
            }
            expect(onchange).toHaveBeenCalled()
        }
    },
)
