import { AppError, catalog, defineError } from '@loanms/errors'
import * as renewalValidator from '@loanms/validator/backoffice/renewal'
import { and, asc, count as countFn, desc, eq, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/sqlite-core'
import { Hono } from 'hono'
import type { ApplyGlobalResponse } from 'hono/client'
import { createMiddleware } from 'hono/factory'

import type { THonoInstance } from '../../types.js'
import {
    apiResponseErrorWrapper,
    apiResponseOkWrapper,
    apiResponsePaginatedOkWrapper,
    getActiveOrganizationId,
} from '../../utilities/helpers.js'
import { isTenantAuthenticated } from '../middleware/isTenantAuthenticated.js'
import { validateRequest } from '../middleware/validateRequest.js'

const renewalNotFound = defineError(
    'RENEWAL_NOT_FOUND',
    'NOT_FOUND',
    'Renewal not found.',
)
const linkedRenewalRetired = defineError(
    'LINKED_RENEWAL_RETIRED',
    'CONFLICT',
    'Start a new loan from the Loans page to release the full principal.',
)

const tenantGuard = isTenantAuthenticated()

const privilegedGuard = createMiddleware<THonoInstance>(async (ctx, next) => {
    if (!ctx.get('isPrivilegedRole')) {
        return apiResponseErrorWrapper(ctx, catalog.authenticationForbidden)
    }
    await next()
})

function renewalReadQuery(ctx: Parameters<typeof getActiveOrganizationId>[0]) {
    const { borrower, loan, loanRenewal } = ctx.get('dbSchema')
    const oldLoan = alias(loan, 'renewal_old_loan')
    const newLoan = alias(loan, 'renewal_new_loan')
    return ctx
        .get('dbClient')
        .select({
            approvedAt: loanRenewal.approvedAt,
            borrowerPublicId: sql<string>`${borrower.publicId}`.as(
                'borrower_public_id',
            ),
            cashReleaseAmountMinor: loanRenewal.cashReleaseAmountMinor,
            newLoanNumber: sql<string>`${newLoan.loanNumber}`.as(
                'new_loan_number',
            ),
            newLoanPublicId: sql<string>`${newLoan.publicId}`.as(
                'new_loan_public_id',
            ),
            partialCreditHandling: loanRenewal.partialCreditHandling,
            previousCompletedInstallmentCount:
                loanRenewal.previousCompletedInstallmentCount,
            previousLoanNumber: sql<string>`${oldLoan.loanNumber}`.as(
                'previous_loan_number',
            ),
            previousLoanPublicId: sql<string>`${oldLoan.publicId}`.as(
                'previous_loan_public_id',
            ),
            previousPartialCreditMinor: loanRenewal.previousPartialCreditMinor,
            previousRemainingInstallmentCount:
                loanRenewal.previousRemainingInstallmentCount,
            processedAt: loanRenewal.processedAt,
            publicId: loanRenewal.publicId,
            renewalPrincipalMinor: loanRenewal.renewalPrincipalAmountMinor,
            renewalSettlementBalanceMinor:
                loanRenewal.renewalSettlementBalanceMinor,
            status: loanRenewal.status,
        })
        .from(loanRenewal)
        .innerJoin(
            oldLoan,
            and(
                eq(oldLoan.organizationId, loanRenewal.organizationId),
                eq(oldLoan.id, loanRenewal.oldLoanId),
            ),
        )
        .innerJoin(
            newLoan,
            and(
                eq(newLoan.organizationId, loanRenewal.organizationId),
                eq(newLoan.id, loanRenewal.newLoanId),
            ),
        )
        .innerJoin(
            borrower,
            and(
                eq(borrower.organizationId, loanRenewal.organizationId),
                eq(borrower.id, oldLoan.borrowerId),
            ),
        )
}

function renewalOutput(
    record: Awaited<ReturnType<typeof renewalReadQuery>>[number],
) {
    return {
        ...record,
        approvedAt: record.approvedAt?.toISOString() ?? null,
        processedAt: record.processedAt.toISOString(),
    }
}

async function readRenewal(
    ctx: Parameters<typeof getActiveOrganizationId>[0],
    publicId: string,
) {
    const { loanRenewal } = ctx.get('dbSchema')
    const [record] = await renewalReadQuery(ctx)
        .where(
            and(
                eq(loanRenewal.organizationId, getActiveOrganizationId(ctx)),
                eq(loanRenewal.publicId, publicId),
            ),
        )
        .limit(1)
    return record ? renewalOutput(record) : null
}

export const renewalsRoute = new Hono<THonoInstance>()
    .post(
        '/quote',
        tenantGuard,
        validateRequest('json', renewalValidator.renewalQuoteInputSchema),
        () => {
            throw new AppError(linkedRenewalRetired)
        },
    )
    .post(
        '/',
        tenantGuard,
        privilegedGuard,
        validateRequest('json', renewalValidator.renewalCreateInputSchema),
        async (ctx) => {
            const { idempotencyKey } = ctx.req.valid('json')
            const { loanRenewal } = ctx.get('dbSchema')
            // Requests completed before linked renewals were retired can still replay.
            const [record] = await renewalReadQuery(ctx)
                .where(
                    and(
                        eq(
                            loanRenewal.organizationId,
                            getActiveOrganizationId(ctx),
                        ),
                        eq(loanRenewal.idempotencyKey, idempotencyKey),
                    ),
                )
                .limit(1)
            if (!record) throw new AppError(linkedRenewalRetired)
            return apiResponseOkWrapper(ctx, { data: renewalOutput(record) })
        },
    )
    .on(
        'QUERY',
        '/readMany',
        tenantGuard,
        validateRequest('json', renewalValidator.renewalReadManyInputSchema),
        async (ctx) => {
            const input = ctx.req.valid('json')
            const { borrower, loan, loanRenewal } = ctx.get('dbSchema')
            const oldLoan = alias(loan, 'renewal_old_loan')
            const { borrowerPublicId, previousLoanPublicId, status } =
                input.filters
            const where = and(
                eq(loanRenewal.organizationId, getActiveOrganizationId(ctx)),
                ...(borrowerPublicId
                    ? [eq(borrower.publicId, borrowerPublicId)]
                    : []),
                ...(previousLoanPublicId
                    ? [eq(oldLoan.publicId, previousLoanPublicId)]
                    : []),
                ...(status ? [eq(loanRenewal.status, status)] : []),
            )
            const [
                [countRow],
                rows,
            ] = await ctx.get('dbClient').batch([
                ctx
                    .get('dbClient')
                    .select({ count: countFn(loanRenewal.id) })
                    .from(loanRenewal)
                    .innerJoin(
                        oldLoan,
                        and(
                            eq(
                                oldLoan.organizationId,
                                loanRenewal.organizationId,
                            ),
                            eq(oldLoan.id, loanRenewal.oldLoanId),
                        ),
                    )
                    .innerJoin(
                        borrower,
                        and(
                            eq(
                                borrower.organizationId,
                                loanRenewal.organizationId,
                            ),
                            eq(borrower.id, oldLoan.borrowerId),
                        ),
                    )
                    .where(where),
                renewalReadQuery(ctx)
                    .where(where)
                    .orderBy(
                        input.sortOrder === 'asc'
                            ? asc(loanRenewal.processedAt)
                            : desc(loanRenewal.processedAt),
                        input.sortOrder === 'asc'
                            ? asc(loanRenewal.id)
                            : desc(loanRenewal.id),
                    )
                    .limit(input.limit)
                    .offset(input.offset),
            ])
            const data = rows.map(renewalOutput)
            return apiResponsePaginatedOkWrapper(ctx, {
                count: countRow.count,
                data,
                limit: input.limit,
                offset: input.offset,
            })
        },
    )
    .get(
        '/read/:publicId',
        tenantGuard,
        validateRequest('param', renewalValidator.renewalReadInputSchema),
        async (ctx) => {
            const { publicId } = ctx.req.valid('param')
            const record = await readRenewal(ctx, publicId)
            if (!record) throw new AppError(renewalNotFound)
            return apiResponseOkWrapper(ctx, { data: record })
        },
    )

export default renewalsRoute
export type RenewalsRouteType = ApplyGlobalResponse<
    typeof renewalsRoute,
    import('../../types.js').TGlobalApiResponses
>
