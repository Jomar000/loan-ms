import { SvelteMap } from 'svelte/reactivity'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-svelte'
import { page } from 'vitest/browser'

import '../../../../app.css'
import type { CollectionItem, Payment, PaymentQuote } from '../types'
import CollectionsPage from './CollectionsPage.svelte'

const collection: CollectionItem = {
    amountDueMinor: 14_000,
    amountPaidMinor: 6_000,
    borrowerName: '__TEST-Partial Borrower',
    borrowerPublicId: '019936e2-b837-7000-8000-000000000001',
    dueDate: '2026-11-11',
    installmentNumber: 2,
    loanInstallmentPublicId: '019936e2-b837-7000-8000-000000000201',
    loanNumber: 'LN-000001',
    loanPublicId: '019936e2-b837-7000-8000-000000000101',
    loanStatus: 'ACTIVE',
    paymentFrequency: 'DAILY',
    remainingAmountMinor: 8_000,
    status: 'PARTIAL',
}
let collections = [collection]
const collectionCache = new SvelteMap<string, CollectionItem[]>()
const passMutation = vi.fn().mockResolvedValue({ passDays: 1 })
const createPayment = vi.fn<() => Promise<Payment>>()
const quotePayment = vi.fn<() => Promise<PaymentQuote>>()

beforeEach(async () => {
    await page.viewport(1280, 900)
    collections = [collection]
    collectionCache.clear()
    createPayment.mockReset()
    quotePayment.mockReset()
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-11-11T04:00:00.000Z'))
})
afterEach(() => {
    vi.useRealTimers()
})

vi.mock('$app/navigation', () => ({ goto: vi.fn() }))
vi.mock('$lib/states/session', () => ({
    useSessionContext: () => ({ data: { organizationSlug: 'alpha' } }),
}))
vi.mock('../queries', () => ({
    createCollectionsBorrowerQuery: () => ({
        data: [collection],
        isError: false,
        isPending: false,
    }),
    createCollectionsDateQuery: () => ({
        get data() {
            return collectionCache.get('data') ?? collections
        },
        isError: false,
        isPending: false,
        refetch: vi.fn(),
    }),
    createLoanPassMutation: () => ({ mutateAsync: passMutation }),
    createPaymentCreateMutation: () => ({ mutateAsync: createPayment }),
    createPaymentQuoteMutation: () => ({ mutateAsync: quotePayment }),
}))

it.each([
    {
        dueDate: '2026-11-09',
        remainingAmountMinor: 14_000,
        amountPaidMinor: 0,
        status: 'PASS' as const,
        label: 'PASS',
        amount: '₱140.00',
    },
    {
        dueDate: '2026-11-09',
        remainingAmountMinor: 8_000,
        amountPaidMinor: 6_000,
        status: 'PARTIAL' as const,
        label: 'Overdue',
        amount: '₱80.00',
    },
    {
        dueDate: '2026-11-12',
        remainingAmountMinor: 8_000,
        amountPaidMinor: 6_000,
        status: 'PARTIAL' as const,
        label: 'Unpaid',
        amount: '₱80.00',
    },
    {
        dueDate: '2026-11-09',
        remainingAmountMinor: 0,
        amountPaidMinor: 14_000,
        status: 'PAID' as const,
        label: 'Paid',
        amount: '₱140.00',
    },
])(
    'makes the $label collection amount visible next to the borrower',
    async ({
        dueDate,
        remainingAmountMinor,
        amountPaidMinor,
        status,
        label,
        amount,
    }) => {
        collections = [
            {
                ...collection,
                dueDate,
                remainingAmountMinor,
                amountPaidMinor,
                status,
            },
        ]
        const screen = await render(CollectionsPage, {
            props: { role: 'owner' },
        })
        await screen.getByLabelText('Collection date').fill(dueDate)
        if (status === 'PAID') {
            await screen
                .getByLabelText('Collection status')
                .selectOptions('PAID')
        }
        await expect
            .element(
                screen.getByRole('columnheader', {
                    name: `${status === 'PAID' ? 'Paid' : 'Unpaid'} collection`,
                }),
            )
            .toBeVisible()
        const row = screen.getByRole('row', { name: /__TEST-Partial Borrower/ })
        await expect
            .element(row.getByText(amount, { exact: true }).first())
            .toBeVisible()
        await expect
            .element(row.getByText(label, { exact: true }).first())
            .toBeVisible()
    },
)

it('shows the selected installment balance when recording a collection payment', async () => {
    const screen = await render(CollectionsPage, { props: { role: 'owner' } })

    await screen
        .getByRole('button', { name: 'Record payment', exact: true })
        .click()
    const dialog = screen.getByRole('dialog', { name: 'Record payment' })
    const summary = dialog.getByRole('region', { name: 'Selected collection' })

    await expect
        .element(summary.getByText('₱80.00', { exact: true }))
        .toBeVisible()
    await expect.element(dialog.getByLabelText('Date selection')).toBeVisible()
    await expect
        .element(summary.getByText(/Installment 2\s*·\s*Due/))
        .toBeVisible()
})

it('confirms PASS without moving an unpaid daily collection', async () => {
    collections = [
        {
            ...collection,
            amountPaidMinor: 0,
            dueDate: '2026-11-11',
            remainingAmountMinor: 14_000,
            status: 'UPCOMING',
        },
    ]
    const screen = await render(CollectionsPage, { props: { role: 'owner' } })
    await screen.getByRole('button', { name: 'PASS', exact: true }).click()
    const dialog = screen.getByRole('alertdialog', { name: 'Record PASS?' })
    await expect
        .element(dialog)
        .toHaveTextContent('Earlier overdue collections stay payable.')
    await expect
        .element(dialog)
        .toHaveTextContent('Original due dates remain unchanged.')
    await dialog.getByRole('button', { name: 'Confirm PASS' }).click()
    await expect
        .poll(() => passMutation)
        .toHaveBeenCalledWith({
            idempotencyKey: expect.any(String),
            loanInstallmentPublicId: collection.loanInstallmentPublicId,
            loanPublicId: collection.loanPublicId,
        })
})

it('defaults to unpaid for the selected date and excludes paid, waived, zero, and noncollectible rows', async () => {
    const paid: CollectionItem = {
        ...collection,
        installmentNumber: 3,
        borrowerName: '__TEST-Paid Borrower',
        amountPaidMinor: 14_000,
        remainingAmountMinor: 0,
        status: 'PAID',
        loanStatus: 'FULLY_PAID',
    }
    collections = [
        collection,
        paid,
        {
            ...collection,
            installmentNumber: 4,
            borrowerName: '__TEST-Waived',
            status: 'WAIVED',
        },
        {
            ...collection,
            installmentNumber: 5,
            borrowerName: '__TEST-Zero',
            amountDueMinor: 0,
            amountPaidMinor: 0,
            remainingAmountMinor: 0,
            status: 'UPCOMING',
        },
        {
            ...collection,
            installmentNumber: 6,
            borrowerName: '__TEST-Other date',
            dueDate: '2026-11-12',
        },
        {
            ...collection,
            installmentNumber: 7,
            borrowerName: '__TEST-Renewed',
            loanStatus: 'RENEWED',
        },
        {
            ...collection,
            installmentNumber: 8,
            borrowerName: '__TEST-PASS',
            status: 'PASS',
            amountPaidMinor: 0,
            remainingAmountMinor: 14_000,
        },
    ]
    const screen = await render(CollectionsPage, { props: { role: 'owner' } })
    await expect
        .element(screen.getByLabelText('Collection status'))
        .toHaveValue('UNPAID')
    await expect
        .element(screen.getByRole('row', { name: /__TEST-Partial Borrower/ }))
        .toBeVisible()
    await expect
        .element(screen.getByRole('row', { name: /__TEST-PASS/ }))
        .toBeVisible()
    for (const name of [
        '__TEST-Paid Borrower',
        '__TEST-Waived',
        '__TEST-Zero',
        '__TEST-Other date',
        '__TEST-Renewed',
    ]) {
        await expect
            .element(screen.getByRole('row', { name: new RegExp(name) }))
            .not.toBeInTheDocument()
    }
    await screen.getByLabelText('Collection status').selectOptions('PAID')
    const paidRow = screen.getByRole('row', { name: /__TEST-Paid Borrower/ })
    await expect.element(paidRow).toBeVisible()
    await expect
        .element(paidRow.getByText('₱140.00', { exact: true }).first())
        .toBeVisible()
    await expect
        .element(screen.getByRole('row', { name: /__TEST-Partial Borrower/ }))
        .not.toBeInTheDocument()
    await expect
        .element(
            screen.getByRole('button', { name: 'Record payment', exact: true }),
        )
        .not.toBeInTheDocument()
    await screen.getByLabelText('Collection status').selectOptions('UNPAID')
    await expect
        .element(screen.getByRole('row', { name: /__TEST-Partial Borrower/ }))
        .toBeVisible()
})

it('keeps daily summary totals when switching between paid and unpaid', async () => {
    collections = [
        collection,
        {
            ...collection,
            installmentNumber: 3,
            borrowerName: '__TEST-Paid Borrower',
            amountPaidMinor: 14_000,
            remainingAmountMinor: 0,
            status: 'PAID',
        },
    ]
    const screen = await render(CollectionsPage, { props: { role: 'owner' } })
    for (const status of [
        'UNPAID',
        'PAID',
    ]) {
        await screen.getByLabelText('Collection status').selectOptions(status)
        await expect
            .element(screen.getByText('₱280.00', { exact: true }))
            .toBeVisible()
        await expect
            .element(screen.getByText('₱200.00', { exact: true }))
            .toBeVisible()
        await expect
            .element(screen.getByText('71.43%', { exact: true }))
            .toBeVisible()
    }
})

it.each([
    true,
    false,
])(
    'updates the unpaid list only after confirmed payment success: %s',
    async (succeeds) => {
        const quote: PaymentQuote = {
            actualOutstandingBalanceAfterPaymentMinor: 0,
            allocations: [
                {
                    allocatedAmountMinor: 8_000,
                    amountDueMinor: 14_000,
                    amountPaidMinor: 14_000,
                    dueDate: collection.dueDate,
                    installmentNumber: collection.installmentNumber,
                    loanInstallmentPublicId: collection.loanInstallmentPublicId,
                    status: 'PAID',
                },
            ],
            amountAllocatedMinor: 8_000,
            amountReceivedMinor: 8_000,
            borrowerPublicId: collection.borrowerPublicId,
            completedInstallmentsAfterPayment: 1,
            loanPublicId: collection.loanPublicId,
            partialPaymentCreditAfterPaymentMinor: 0,
            remainingInstallmentsAfterPayment: 0,
            unallocatedMinor: 0,
        }
        quotePayment.mockResolvedValue(quote)
        if (succeeds) {
            createPayment.mockImplementation(async () => {
                collectionCache.set('data', [
                    {
                        ...collection,
                        amountPaidMinor: 14_000,
                        remainingAmountMinor: 0,
                        status: 'PAID',
                        loanStatus: 'FULLY_PAID',
                    },
                ])
                const posted: Payment = {
                    ...quote,
                    notes: null,
                    paymentDate: collection.dueDate,
                    paymentMethod: 'CASH',
                    paymentNumber: '__TEST-PAY-001',
                    paymentTypeSnapshot: 'DAILY',
                    publicId: '019936e2-b837-7000-8000-000000000301',
                    referenceNumber: '__TEST-PAY-001',
                    status: 'POSTED',
                }
                return { ...posted, payments: [posted] }
            })
        } else {
            createPayment.mockRejectedValue(
                new Error('__TEST-Payment rejected'),
            )
        }
        const screen = await render(CollectionsPage, {
            props: { role: 'owner' },
        })
        await screen
            .getByRole('button', { name: 'Record payment', exact: true })
            .click()
        await screen.getByLabelText('Amount received (PHP)').fill('80')
        await screen
            .getByRole('button', { name: 'Calculate allocation' })
            .click()
        await screen.getByRole('button', { name: 'Post payment' }).click()
        if (succeeds) {
            const receipt = screen.getByRole('dialog', {
                name: 'Payment receipt',
            })
            await expect.element(receipt).toBeVisible()
            await receipt
                .getByRole('button', { name: 'Close', exact: true })
                .first()
                .click()
            await expect
                .element(
                    screen.getByText('No unpaid collections', { exact: true }),
                )
                .toBeVisible()
            await expect
                .element(
                    screen.getByRole('row', {
                        name: /__TEST-Partial Borrower/,
                    }),
                )
                .not.toBeInTheDocument()
            await screen
                .getByLabelText('Collection status')
                .selectOptions('PAID')
            await expect
                .element(
                    screen.getByRole('row', {
                        name: /__TEST-Partial Borrower/,
                    }),
                )
                .toBeVisible()
        } else {
            await expect
                .element(screen.getByRole('button', { name: 'Post payment' }))
                .toBeEnabled()
            await screen
                .getByRole('button', { name: 'Cancel', exact: true })
                .click()
            await expect
                .element(
                    screen.getByRole('row', {
                        name: /__TEST-Partial Borrower/,
                    }),
                )
                .toBeVisible()
        }
        expect(createPayment).toHaveBeenCalledOnce()
    },
)
