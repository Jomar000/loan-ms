import { describe, expect, it, vi } from 'vitest'
import { render } from 'vitest-browser-svelte'

import RenewalOriginationPage from './RenewalOriginationPage.svelte'

const borrowerPublicId = '019936e2-b837-7000-8000-000000000001'
const previousLoanPublicId = '019936e2-b837-7000-8000-000000000101'

vi.mock('$lib/modules/loan/queries', () => ({
    createLoanCreateMutation: () => ({ mutateAsync: vi.fn() }),
    createLoanDetailQuery: (
        _scope: unknown,
        options: { readonly publicId: string },
    ) => ({
        data:
            options.publicId === previousLoanPublicId
                ? { borrowerPublicId }
                : undefined,
        isPending: false,
    }),
    createLoanProductsQuery: () => ({
        data: [
            {
                isActive: true,
                name: 'Regular 60-Day Loan',
                paymentFrequency: 'DAILY',
                publicId: '019936e2-b837-7000-8000-000000000010',
            },
        ],
        isPending: false,
    }),
    createLoanQuoteMutation: () => ({ mutateAsync: vi.fn() }),
}))
vi.mock('$lib/states/session', () => ({
    useSessionContext: () => ({ data: { organizationSlug: 'alpha' } }),
}))

describe('Old renewal links', () => {
    it('prefills the borrower in the new loan form', async () => {
        const screen = await render(RenewalOriginationPage, {
            props: { previousLoanPublicId, role: 'owner' },
        })

        await expect
            .element(
                screen.getByRole('heading', { name: 'New loan calculator' }),
            )
            .toBeVisible()
        await expect
            .element(screen.getByLabelText('Borrower ID'))
            .toHaveValue(borrowerPublicId)
        await expect
            .element(screen.getByLabelText('Principal amount (PHP)'))
            .toHaveValue(null)
    })

    it('lets an administrator enter a borrower when the old loan is unavailable', async () => {
        const screen = await render(RenewalOriginationPage, {
            props: {
                previousLoanPublicId: '019936e2-b837-7000-8000-000000000103',
                role: 'admin',
            },
        })

        const borrower = screen.getByLabelText('Borrower ID')
        await expect.element(borrower).toHaveValue('')
        await borrower.fill(borrowerPublicId)
        await expect.element(borrower).toHaveValue(borrowerPublicId)
    })
})
