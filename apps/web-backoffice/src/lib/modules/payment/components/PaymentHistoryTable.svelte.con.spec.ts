import { beforeEach, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-svelte'

import '../../../../app.css'
import type { Payment } from '../types'
import PaymentHistoryTable from './PaymentHistoryTable.svelte'

const payment: Payment = {
    actualOutstandingBalanceAfterPaymentMinor: 826_000,
    allocations: [],
    amountAllocatedMinor: 14_000,
    amountReceivedMinor: 14_000,
    borrowerPublicId: '019936e2-b837-7000-8000-000000000001',
    completedInstallmentsAfterPayment: 1,
    loanPublicId: '019936e2-b837-7000-8000-000000000101',
    notes: '__TEST Payment history note',
    partialPaymentCreditAfterPaymentMinor: 0,
    paymentDate: '2026-10-04',
    paymentMethod: 'CASH',
    paymentNumber: 'PAY-000001',
    paymentTypeSnapshot: 'DAILY',
    publicId: '019936e2-b837-7000-8000-000000000201',
    referenceNumber: 'PAY-000001',
    remainingInstallmentsAfterPayment: 59,
    status: 'POSTED',
    unallocatedMinor: 0,
}
let payments = [payment]
const reversePayment = vi.fn().mockResolvedValue(undefined)

beforeEach(() => {
    payments = [payment]
    reversePayment.mockClear()
})

vi.mock('$lib/states/session', () => ({
    useSessionContext: () => ({ data: { organizationSlug: 'alpha' } }),
}))
vi.mock('../queries', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../queries')>()),
    createPaymentListQuery: () => ({
        data: { data: payments },
        isError: false,
        isPending: false,
        refetch: vi.fn(),
    }),
    createPaymentReverseMutation: () => ({ mutateAsync: reversePayment }),
}))

it('shows a payment note in the payment history record', async () => {
    const screen = await render(PaymentHistoryTable, {
        props: { borrowerPublicId: payment.borrowerPublicId },
    })

    await expect
        .element(screen.getByText('Notes', { exact: true }))
        .toBeVisible()
    await expect
        .element(
            screen.getByText('__TEST Payment history note', { exact: true }),
        )
        .toBeVisible()
})

function coveredPayments(): Payment[] {
    return Array.from({ length: 6 }, (_, index) => ({
        ...payment,
        publicId: `019936e2-b837-7000-8000-00000000040${index}`,
        paymentNumber: `PAY-00000${index + 1}`,
        allocations: [
            {
                allocatedAmountMinor: 20_000,
                amountDueMinor: 20_000,
                amountPaidMinor: 20_000,
                dueDate: `2026-11-${15 + index}`,
                installmentNumber: index + 1,
                loanInstallmentPublicId: `019936e2-b837-7000-8000-00000000030${index}`,
                status: 'PAID',
            },
        ],
        amountAllocatedMinor: 20_000,
        amountReceivedMinor: 20_000,
        completedInstallmentsAfterPayment: index + 1,
        paymentDate: '2026-11-25',
        remainingInstallmentsAfterPayment: 59 - index,
        actualOutstandingBalanceAfterPaymentMinor: 820_000 - index * 20_000,
    }))
}

it('shows each covered date as a complete daily row with its own amount and running balance', async () => {
    payments = coveredPayments()
    const screen = await render(PaymentHistoryTable, {
        props: { borrowerPublicId: payment.borrowerPublicId },
    })

    for (let day = 15; day <= 20; day += 1) {
        const row = screen.getByRole('row', {
            name: new RegExp(`11/${day}/2026`),
        })
        await expect.element(row).toBeVisible()
        await expect
            .element(row.getByRole('cell', { name: '₱200.00', exact: true }))
            .toBeVisible()
        await expect
            .element(
                row.getByRole('cell', {
                    name: payment.loanPublicId,
                    exact: true,
                }),
            )
            .toBeVisible()
        await expect
            .element(row.getByRole('cell', { name: 'DAILY', exact: true }))
            .toBeVisible()
        await expect
            .element(row.getByRole('cell', { name: '11/25/2026', exact: true }))
            .toBeVisible()
        await expect
            .element(
                row.getByRole('cell', {
                    name: '__TEST Payment history note',
                    exact: true,
                }),
            )
            .toBeVisible()
        await expect
            .element(row.getByRole('cell', { name: 'POSTED', exact: true }))
            .toBeVisible()
        const balance = `₱${(8_200 - (day - 15) * 200).toLocaleString('en-PH')}.00`
        await expect
            .element(row.getByRole('cell', { name: balance, exact: true }))
            .toBeVisible()
        expect(row.getByRole('cell').elements()).toHaveLength(9)
    }
    expect(screen.getByRole('row').elements()).toHaveLength(7)
    expect(
        screen.getByRole('cell', { name: '₱1,200.00', exact: true }).elements(),
    ).toHaveLength(0)
    expect(
        screen.getByRole('cell', { name: '₱7,200.00', exact: true }).elements(),
    ).toHaveLength(1)
    expect(
        screen
            .getByRole('cell', { name: '11/25/2026', exact: true })
            .elements(),
    ).toHaveLength(6)
    expect(
        screen.getByRole('button', { name: /Reverse payment/ }).elements(),
    ).toHaveLength(6)
})

it('keeps payment-date filtering on the actual transaction date for all covered rows', async () => {
    payments = coveredPayments()
    const screen = await render(PaymentHistoryTable, {
        props: { borrowerPublicId: payment.borrowerPublicId },
    })
    await screen.getByLabelText('Payments to date').fill('2026-11-20')
    await expect
        .element(screen.getByText('No matching payments', { exact: true }))
        .toBeVisible()
    await screen.getByLabelText('Payments to date').fill('2026-11-25')
    expect(screen.getByRole('row').elements()).toHaveLength(7)
})

it('reverses only the actual payment ID of the selected daily row', async () => {
    payments = coveredPayments()
    const screen = await render(PaymentHistoryTable, {
        props: { borrowerPublicId: payment.borrowerPublicId },
    })
    await screen
        .getByRole('row', { name: /11\/20\/2026/ })
        .getByRole('button', { name: /Reverse payment PAY-000006/ })
        .click()
    const dialog = screen.getByRole('dialog', { name: 'Reverse payment?' })
    await expect.element(dialog).toHaveTextContent('PAY-000006')
    await dialog
        .getByLabelText('Reversal reason')
        .fill('__TEST-Multiple date correction')
    await dialog
        .getByRole('button', { name: 'Reverse payment', exact: true })
        .click()
    expect(reversePayment).toHaveBeenCalledExactlyOnceWith({
        publicId: payments[5]!.publicId,
        reason: '__TEST-Multiple date correction',
    })
})

it('shows every covered row for a reversed transaction without offering another reversal', async () => {
    payments = coveredPayments().map((item) => ({
        ...item,
        status: 'REVERSED',
    }))
    const screen = await render(PaymentHistoryTable, {
        props: { borrowerPublicId: payment.borrowerPublicId },
    })
    expect(screen.getByRole('row').elements()).toHaveLength(7)
    expect(
        screen.getByRole('cell', { name: 'REVERSED', exact: true }).elements(),
    ).toHaveLength(6)
    await expect
        .element(screen.getByRole('button', { name: /Reverse payment/ }))
        .not.toBeInTheDocument()
})
