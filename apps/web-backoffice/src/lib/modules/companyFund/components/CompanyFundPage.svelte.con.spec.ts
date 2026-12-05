import { describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-svelte'

import CompanyFundPage from './CompanyFundPage.svelte'

const mocks = vi.hoisted(() => ({
    inject: vi.fn(async () => undefined),
    manual: vi.fn(async () => undefined),
    setup: vi.fn(async () => undefined),
    summary: null as Record<string, unknown> | null,
    withdraw: vi.fn(async () => undefined),
}))

vi.mock('$lib/states/session', () => ({
    useSessionContext: () => ({ data: { organizationSlug: 'alpha' } }),
}))
vi.mock('$lib/utilities/idempotencyKey', () => ({
    createIdempotencyKeyLifecycle: () => ({
        abandonAttempt: vi.fn(),
        claim: () => ({
            key: '019936e2-b837-7000-8000-000000000401',
            ok: true,
        }),
        confirmSuccess: vi.fn(),
    }),
}))
vi.mock('svelte-sonner', () => ({
    toast: { error: vi.fn(), success: vi.fn() },
}))
vi.mock('../queries', () => ({
    createCapitalInjectionMutation: () => ({ mutateAsync: mocks.inject }),
    createCapitalTransactionsQuery: () => ({
        data: { data: [] },
        isError: false,
        isPending: false,
        refetch: vi.fn(),
    }),
    createCapitalWithdrawalMutation: () => ({ mutateAsync: mocks.withdraw }),
    createCompanyFundSetupMutation: () => ({ mutateAsync: mocks.setup }),
    createCompanyFundSummaryQuery: () => ({
        get data() {
            return mocks.summary
        },
        isError: false,
        isPending: false,
        refetch: vi.fn(),
    }),
    createManualFundTransactionMutation: () => ({
        mutateAsync: mocks.manual,
    }),
}))

function configuredSummary() {
    return {
        additionalCapitalMinor: 0,
        availableCashMinor: 500_000,
        capitalWithdrawnMinor: 0,
        currency: 'PHP',
        expensesMinor: 0,
        fundPublicId: '019936e2-b837-7000-8000-000000000101',
        interestCollectedMinor: 0,
        netEarningsMinor: 0,
        openingCapitalMinor: 500_000,
        outstandingPrincipalMinor: 0,
        principalCollectedMinor: 0,
        principalReleasedMinor: 0,
        refundedMinor: 0,
        renewalReleasedMinor: 0,
        writeOffsMinor: 0,
    }
}

describe('Company fund page', () => {
    it('sets up opening capital with an idempotency key when the primary fund is absent', async () => {
        mocks.summary = null
        const screen = await render(CompanyFundPage, {
            props: { role: 'admin' },
        })

        await screen.getByRole('button', { name: 'Set up fund' }).click()
        await screen.getByLabelText('Fund name').fill('Operating Fund')
        await screen.getByLabelText('Starting amount').fill('5000')
        await screen
            .getByRole('button', { name: 'Save starting amount' })
            .click()

        await expect
            .poll(() => mocks.setup)
            .toHaveBeenCalledWith(
                expect.objectContaining({
                    fundName: 'Operating Fund',
                    idempotencyKey: '019936e2-b837-7000-8000-000000000401',
                    openingCapitalMinor: 500_000,
                }),
            )
    })

    it('allows a privileged administrator to inject capital but not withdraw it', async () => {
        mocks.summary = configuredSummary()
        const screen = await render(CompanyFundPage, {
            props: { role: 'admin' },
        })

        await expect
            .element(screen.getByRole('button', { name: 'Withdraw money' }))
            .not.toBeInTheDocument()
        await screen.getByRole('button', { name: 'Add money' }).click()
        await screen.getByLabelText('Amount added (PHP)').fill('2500')
        await screen.getByLabelText('Reason').fill('Owner contribution')
        await screen.getByRole('button', { name: 'Save', exact: true }).click()

        await expect
            .poll(() => mocks.inject)
            .toHaveBeenCalledWith(
                expect.objectContaining({
                    amountMinor: 250_000,
                    idempotencyKey: '019936e2-b837-7000-8000-000000000401',
                    reason: 'Owner contribution',
                }),
            )
    })

    it('renders the destructive withdrawal control only for owners', async () => {
        mocks.summary = configuredSummary()
        const screen = await render(CompanyFundPage, {
            props: { role: 'owner' },
        })

        await expect
            .element(screen.getByRole('button', { name: 'Withdraw money' }))
            .toBeVisible()
    })

    it('explains that an unpaid loan loss takes money out after selecting a money-in correction', async () => {
        mocks.summary = configuredSummary()
        const screen = await render(CompanyFundPage, {
            props: { role: 'owner' },
        })

        await screen
            .getByRole('button', { name: 'Record expense or other change' })
            .click()
        const activity = screen.getByLabelText('What happened?')
        const effect = screen.getByLabelText('Effect on fund')
        await activity.selectOptions('ADJUSTMENT')
        await effect.selectOptions('IN')

        await activity.selectOptions('WRITE_OFF')
        await expect.element(effect).not.toBeInTheDocument()
        await expect
            .element(
                screen.getByText(
                    'This reduces the money available in the fund.',
                ),
            )
            .toBeVisible()
        await screen.getByLabelText('Amount (PHP)').fill('150')
        await screen.getByLabelText('Reason').fill('Loan cannot be collected')
        await screen.getByRole('button', { name: 'Save change' }).click()

        await expect
            .poll(() => mocks.manual)
            .toHaveBeenCalledWith(
                expect.objectContaining({
                    amountMinor: 15_000,
                    direction: 'OUT',
                    transactionType: 'WRITE_OFF',
                }),
            )
    })
})
