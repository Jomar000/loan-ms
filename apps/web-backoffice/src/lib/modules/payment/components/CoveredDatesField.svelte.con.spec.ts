import { beforeEach, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-svelte'

import '../../../../app.css'
import type { CollectionItem } from '../types'
import CoveredDatesField from './CoveredDatesField.svelte'

const mocks = vi.hoisted(() => ({ schedule: [] as CollectionItem[] }))

vi.mock('$lib/states/session', () => ({
    useSessionContext: () => ({ data: { organizationSlug: 'alpha' } }),
}))
vi.mock('../queries', () => ({
    createCollectionsBorrowerQuery: () => ({
        data: mocks.schedule,
        isError: false,
        isPending: false,
    }),
}))

beforeEach(() => {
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

it('keeps the complete schedule visible for ranges while selecting only unpaid dates', async () => {
    const onUseTotal = vi.fn()
    const screen = await render(CoveredDatesField, {
        props: {
            borrowerPublicId: mocks.schedule[0]!.borrowerPublicId,
            loanPublicId: mocks.schedule[0]!.loanPublicId,
            onchange: vi.fn(),
            onUseTotal,
        },
    })
    await screen.getByLabelText('Date selection').selectOptions('range')
    await screen.getByLabelText('Cover from').fill('2026-11-13')
    await screen.getByLabelText('Cover through').fill('2026-11-16')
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
