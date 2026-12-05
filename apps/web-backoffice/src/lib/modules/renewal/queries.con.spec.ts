import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
    fetchRenewals: vi.fn(async () => ({
        count: 0,
        data: [],
        limit: 25,
        offset: 0,
    })),
}))

vi.mock('@tanstack/svelte-query', () => ({
    createQuery: (factory: () => unknown) => factory(),
}))

vi.mock('./api', () => mocks)

import { createRenewalListQuery } from './queries'

describe('Renewal query utilities', () => {
    beforeEach(() => {
        vi.clearAllMocks()
    })

    it('scopes a renewal history query to its tenant and applied status', async () => {
        const query = createRenewalListQuery(
            { organizationSlug: 'alpha' },
            {
                request: {
                    filters: { status: 'RELEASED' },
                    limit: 25,
                    offset: 0,
                    sortOrder: 'desc',
                },
            },
        ) as unknown as {
            queryFn: () => Promise<unknown>
            queryKey: readonly unknown[]
        }

        await expect(query.queryFn()).resolves.toEqual({
            count: 0,
            data: [],
            limit: 25,
            offset: 0,
        })
        expect(query.queryKey).toEqual([
            'alpha',
            'renewal',
            'readMany',
            {
                filters: { status: 'RELEASED' },
                limit: 25,
                offset: 0,
                sortOrder: 'desc',
            },
        ])
    })
})
