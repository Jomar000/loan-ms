import { AppError, catalog, defineError } from '@loanms/errors'
import * as paymentValidator from '@loanms/validator/backoffice/payment'
import {
    and,
    asc,
    count as countFn,
    desc,
    eq,
    gt,
    inArray,
    isNull,
    or,
    sql,
} from 'drizzle-orm'
import { Hono } from 'hono'
import type { ApplyGlobalResponse } from 'hono/client'
import { createMiddleware } from 'hono/factory'
import { v7 as uuidv7 } from 'uuid'

import {
    borrowerTagRecalculationStatements,
    classifyBorrowerPaymentTag,
    countMissedInstallments,
    currentManilaDate,
} from '../../services/borrowerPaymentTag.js'
import {
    installmentStatusSql,
    manualPassPredicate,
} from '../../services/installmentStatus.js'
import { allocatePaymentFifo } from '../../services/loanCalculation/index.js'
import {
    individualPaymentPredicate,
    individualPaymentStatements,
    paymentAllocationSequence,
    paymentRequestFingerprint,
    planDatedPayments,
    type TPaymentRecord,
    type TPaymentReceipt,
} from '../../services/paymentReceipt.js'
import {
    readRuntimeSystemSettings,
    type TRuntimeSystemSettings,
} from '../../services/systemSettings.js'
import type { THonoInstance } from '../../types.js'
import {
    apiResponseErrorWrapper,
    apiResponseOkWrapper,
    apiResponsePaginatedOkWrapper,
    auditTrailAfterChangeStatement,
    auditTrailLogger,
    getActiveOrganizationId,
    markAuditTrailRecorded,
    parseAuthRoles,
} from '../../utilities/helpers.js'
import { isTenantAuthenticated } from '../middleware/isTenantAuthenticated.js'
import { validateRequest } from '../middleware/validateRequest.js'

const loanNotCollectible = defineError(
    'LOAN_NOT_COLLECTIBLE',
    'CONFLICT',
    'Loan is not available for payment collection.',
)
const paymentNotFound = defineError(
    'PAYMENT_NOT_FOUND',
    'NOT_FOUND',
    'Payment not found.',
)
const paymentIdempotencyConflict = defineError(
    'PAYMENT_IDEMPOTENCY_CONFLICT',
    'CONFLICT',
    'Retry the original payment request without changing its amount, dates, or details.',
)
const receiptReversalConflict = defineError(
    'PAYMENT_RECEIPT_REVERSAL_CONFLICT',
    'CONFLICT',
    'Reverse an individual dated payment instead of the original collection receipt.',
)
const paymentLedgerConflict = defineError(
    'PAYMENT_LEDGER_CONFLICT',
    'CONFLICT',
    'This payment cannot be reversed because its original fund entries do not reconcile.',
)
const paymentReverseConflict = defineError(
    'PAYMENT_REVERSE_CONFLICT',
    'CONFLICT',
    'Payment cannot be reversed from its current state.',
)
const paymentWriteConflict = defineError(
    'PAYMENT_WRITE_CONFLICT',
    'CONFLICT',
    'Payment could not be recorded because the loan changed. Refresh and retry.',
)
const paymentFrequencyDisabled = defineError(
    'PAYMENT_FREQUENCY_DISABLED',
    'CONFLICT',
    'Payments for this loan frequency are disabled by system settings.',
)
const paymentCoverageInvalid = defineError(
    'PAYMENT_COVERAGE_INVALID',
    'CONFLICT',
    'Paid, waived, and unavailable installment dates cannot be selected. Refresh the schedule and select unpaid dates.',
)
const partialPaymentDisabled = defineError(
    'PARTIAL_PAYMENT_DISABLED',
    'CONFLICT',
    'Partial payments are not allowed. Pay the full remaining balance of the covered installment dates.',
)
const excessPaymentDisabled = defineError(
    'PAYMENT_EXCESS_CREDIT_NOT_ALLOWED',
    'CONFLICT',
    'Excess payment credit is not allowed. Enter the exact remaining balance of the installment dates being paid.',
)
const advancePaymentDisabled = defineError(
    'ADVANCE_PAYMENT_DISABLED',
    'CONFLICT',
    'Advance payments are disabled by system settings.',
)
const loanPassConflict = defineError(
    'LOAN_PASS_CONFLICT',
    'CONFLICT',
    'Only an unpaid upcoming daily installment can be passed. Refresh the schedule and try again.',
)
const loanPassDailyOnly = defineError(
    'LOAN_PASS_DAILY_ONLY',
    'CONFLICT',
    'PASS is available only for daily loan installments.',
)
const loanPassIdempotencyConflict = defineError(
    'LOAN_PASS_IDEMPOTENCY_CONFLICT',
    'CONFLICT',
    'Retry the unresolved PASS request without changing the selected installment.',
)
const primaryFundRequired = defineError(
    'PRIMARY_COMPANY_FUND_REQUIRED',
    'CONFLICT',
    'A primary company fund with opening capital must be configured before financial postings.',
)

const tenantGuard = isTenantAuthenticated()
const privilegedGuard = createMiddleware<THonoInstance>(async (ctx, next) => {
    if (!ctx.get('isPrivilegedRole')) {
        return apiResponseErrorWrapper(ctx, catalog.authenticationForbidden)
    }
    await next()
})

const paymentReadRoles = new Set([
    'admin',
    'auditor',
    'cashier',
    'collector',
    'owner',
    'viewer',
])
const paymentWriteRoles = new Set([
    'admin',
    'cashier',
    'collector',
    'owner',
])

function hasPaymentRole(
    ctx: Parameters<typeof getActiveOrganizationId>[0],
    allowedRoles: ReadonlySet<string>,
) {
    return parseAuthRoles(ctx.get('role') ?? '').some((role) =>
        allowedRoles.has(role),
    )
}

async function assertPaymentScope(
    ctx: Parameters<typeof getActiveOrganizationId>[0],
    loanPublicId: string,
) {
    if (!hasPaymentRole(ctx, paymentWriteRoles)) {
        throw new AppError(catalog.authenticationForbidden)
    }

    const roles = parseAuthRoles(ctx.get('role') ?? '')
    if (roles.some((role) => role === 'owner' || role === 'admin')) return
    if (!roles.includes('collector')) return

    const { loan, loanCollectionAssignment } = ctx.get('dbSchema')
    const [assignment] = await ctx
        .get('dbClient')
        .select({ id: loanCollectionAssignment.id })
        .from(loanCollectionAssignment)
        .innerJoin(
            loan,
            and(
                eq(
                    loan.organizationId,
                    loanCollectionAssignment.organizationId,
                ),
                eq(loan.id, loanCollectionAssignment.loanId),
            ),
        )
        .where(
            and(
                eq(
                    loanCollectionAssignment.organizationId,
                    getActiveOrganizationId(ctx),
                ),
                eq(
                    loanCollectionAssignment.collectorUserId,
                    ctx.get('user')!.id,
                ),
                isNull(loanCollectionAssignment.unassignedAt),
                eq(loan.publicId, loanPublicId),
            ),
        )
        .limit(1)
    if (!assignment) throw new AppError(catalog.authenticationForbidden)
}

function assertPaymentReadRole(
    ctx: Parameters<typeof getActiveOrganizationId>[0],
) {
    if (!hasPaymentRole(ctx, paymentReadRoles)) {
        throw new AppError(catalog.authenticationForbidden)
    }
}

type TInstallment = {
    amountDueMinor: number
    amountPaidMinor: number
    dueDate: string
    id: number
    installmentNumber: number
    manualPass: number
    paidAt: Date | null
    publicId: string
    status: 'OVERDUE' | 'PAID' | 'PARTIAL' | 'UPCOMING' | 'WAIVED'
}

type TPaymentLoan = {
    actualOutstandingBalanceMinor: number
    borrowerId: number
    borrowerPublicId: string
    completedInstallmentCount: number
    expectedCompletionDate: string
    id: number
    installmentCount: number
    paymentFrequency: 'DAILY' | 'MONTHLY' | 'WEEKLY'
    passDays: number
    principalAmountMinor: number
    publicId: string
    status: 'ACTIVE' | 'FULLY_PAID' | 'OVERDUE' | 'RENEWED' | 'WRITTEN_OFF'
    totalAmountPaidMinor: number
}

const installmentStatusAfterPayment = (
    installment: Pick<TInstallment, 'amountDueMinor' | 'dueDate'>,
    amountPaidMinor: number,
    paymentDate: string,
): TInstallment['status'] => {
    if (amountPaidMinor === installment.amountDueMinor) return 'PAID'
    if (amountPaidMinor > 0) return 'PARTIAL'
    return installment.dueDate < paymentDate ? 'OVERDUE' : 'UPCOMING'
}

async function readPaymentLoan(
    ctx: Parameters<typeof getActiveOrganizationId>[0],
    publicId: string,
): Promise<TPaymentLoan | null> {
    const { borrower, loan } = ctx.get('dbSchema')
    const [record] = await ctx
        .get('dbClient')
        .select({
            actualOutstandingBalanceMinor: loan.actualOutstandingBalanceMinor,
            borrowerId: loan.borrowerId,
            borrowerPublicId: borrower.publicId,
            completedInstallmentCount: loan.completedInstallmentCount,
            expectedCompletionDate: loan.expectedCompletionDate,
            id: loan.id,
            installmentCount: loan.installmentCount,
            paymentFrequency: loan.paymentFrequency,
            passDays: loan.passedDays,
            principalAmountMinor: loan.principalAmountMinor,
            publicId: loan.publicId,
            status: loan.status,
            totalAmountPaidMinor: loan.totalAmountPaidMinor,
        })
        .from(loan)
        .innerJoin(
            borrower,
            and(
                eq(borrower.organizationId, loan.organizationId),
                eq(borrower.id, loan.borrowerId),
            ),
        )
        .where(
            and(
                eq(loan.organizationId, getActiveOrganizationId(ctx)),
                eq(loan.publicId, publicId),
            ),
        )
        .limit(1)
    return (record as TPaymentLoan | undefined) ?? null
}

const loanPassOutput = (
    loan: Pick<
        TPaymentLoan,
        'expectedCompletionDate' | 'passDays' | 'publicId'
    >,
) => ({
    expectedCompletionDate: loan.expectedCompletionDate,
    loanPublicId: loan.publicId,
    passDays: loan.passDays,
})

async function readLoanPassReplay(
    ctx: Parameters<typeof getActiveOrganizationId>[0],
    idempotencyKey: string,
) {
    const { loan, loanCollectionPass, loanInstallment } = ctx.get('dbSchema')
    const [record] = await ctx
        .get('dbClient')
        .select({
            loanInstallmentPublicId: loanInstallment.publicId,
            loanPublicId: loan.publicId,
        })
        .from(loanCollectionPass)
        .innerJoin(
            loan,
            and(
                eq(loan.organizationId, loanCollectionPass.organizationId),
                eq(loan.id, loanCollectionPass.loanId),
            ),
        )
        .innerJoin(
            loanInstallment,
            and(
                eq(
                    loanInstallment.organizationId,
                    loanCollectionPass.organizationId,
                ),
                eq(loanInstallment.id, loanCollectionPass.loanInstallmentId),
            ),
        )
        .where(
            and(
                eq(
                    loanCollectionPass.organizationId,
                    getActiveOrganizationId(ctx),
                ),
                eq(loanCollectionPass.idempotencyKey, idempotencyKey),
            ),
        )
        .limit(1)
    if (!record) return null
    const paymentLoan = await readPaymentLoan(ctx, record.loanPublicId)
    return paymentLoan
        ? {
              loan: paymentLoan,
              loanInstallmentPublicId: record.loanInstallmentPublicId,
          }
        : null
}

async function readInstallments(
    ctx: Parameters<typeof getActiveOrganizationId>[0],
    loanId: number,
): Promise<TInstallment[]> {
    const { loanInstallment } = ctx.get('dbSchema')
    return ctx
        .get('dbClient')
        .select({
            amountDueMinor: loanInstallment.amountDueMinor,
            amountPaidMinor: loanInstallment.amountPaidMinor,
            dueDate: loanInstallment.dueDate,
            id: loanInstallment.id,
            installmentNumber: loanInstallment.installmentNumber,
            manualPass: sql<number>`CASE WHEN ${sql.raw(manualPassPredicate)} THEN 1 ELSE 0 END`,
            paidAt: loanInstallment.paidAt,
            publicId: loanInstallment.publicId,
            status: loanInstallment.status,
        })
        .from(loanInstallment)
        .where(
            and(
                eq(
                    loanInstallment.organizationId,
                    getActiveOrganizationId(ctx),
                ),
                eq(loanInstallment.loanId, loanId),
            ),
        )
        .orderBy(asc(loanInstallment.installmentNumber)) as Promise<
        TInstallment[]
    >
}

function quotePayment(
    loan: TPaymentLoan,
    installments: TInstallment[],
    amountReceivedMinor: number,
    paymentDate: string,
    coveredDates?: string[],
) {
    if (coveredDates) {
        const dates = new Set(coveredDates)
        const covered = installments.filter((installment) =>
            dates.has(installment.dueDate),
        )
        if (
            covered.length !== dates.size ||
            covered.some(
                (installment) =>
                    installment.amountPaidMinor >= installment.amountDueMinor ||
                    installment.status === 'PAID' ||
                    installment.status === 'WAIVED',
            )
        ) {
            throw new AppError(paymentCoverageInvalid)
        }
    }
    const paymentInstallments = installments.map((installment) => ({
        amountDueCents: installment.amountDueMinor,
        amountPaidCents: installment.amountPaidMinor,
        dueDate: installment.dueDate,
        installmentNumber: installment.installmentNumber,
    }))
    // Explicit dates receive the payment; automatic mode remains oldest first.
    const allocation = allocatePaymentFifo(
        paymentInstallments,
        amountReceivedMinor,
        coveredDates
            ? installments
                  .filter((item) => coveredDates.includes(item.dueDate))
                  .map((item) => item.installmentNumber)
            : undefined,
    )
    const allocationByNumber = new Map(
        allocation.allocations.map((entry) => [
            entry.installmentNumber,
            entry,
        ]),
    )
    const updatedByNumber = new Map(
        allocation.installments.map((entry) => [
            entry.installmentNumber,
            entry,
        ]),
    )
    const allocations = installments.flatMap((installment) => {
        const entry = allocationByNumber.get(installment.installmentNumber)
        const updated = updatedByNumber.get(installment.installmentNumber)!
        return entry
            ? [
                  {
                      allocatedAmountMinor: entry.amountAllocatedCents,
                      amountDueMinor: installment.amountDueMinor,
                      amountPaidMinor: updated.amountPaidCents,
                      dueDate: installment.dueDate,
                      installmentNumber: installment.installmentNumber,
                      loanInstallmentPublicId: installment.publicId,
                      status: installmentStatusAfterPayment(
                          installment,
                          updated.amountPaidCents,
                          paymentDate,
                      ),
                  },
              ]
            : []
    })
    const hasOverdue = allocation.installments.some(
        (installment) =>
            installment.amountPaidCents < installment.amountDueCents &&
            installment.dueDate < paymentDate &&
            !(
                loan.paymentFrequency === 'DAILY' &&
                installment.amountPaidCents === 0 &&
                (installments.find(
                    (item) =>
                        item.installmentNumber ===
                        installment.installmentNumber,
                )!.manualPass === 1 ||
                    allocation.installments.some(
                        (later) =>
                            later.dueDate > installment.dueDate &&
                            later.amountPaidCents > 0,
                    ))
            ),
    )
    return {
        allocations,
        amountAllocatedMinor: allocation.amountAppliedCents,
        amountReceivedMinor,
        unallocatedMinor: allocation.unappliedAmountCents,
        borrowerPublicId: loan.borrowerPublicId,
        completedInstallmentsAfterPayment: allocation.completedInstallmentCount,
        actualOutstandingBalanceAfterPaymentMinor:
            allocation.actualOutstandingBalanceCents,
        loanPublicId: loan.publicId,
        partialPaymentCreditAfterPaymentMinor:
            allocation.partialPaymentCreditCents,
        remainingInstallmentsAfterPayment:
            loan.installmentCount - allocation.completedInstallmentCount,
        nextLoanStatus:
            allocation.actualOutstandingBalanceCents === 0
                ? 'FULLY_PAID'
                : hasOverdue
                  ? 'OVERDUE'
                  : 'ACTIVE',
    }
}

async function quotePaymentWithPass(
    ctx: Parameters<typeof getActiveOrganizationId>[0],
    loan: TPaymentLoan,
    installments: TInstallment[],
    input: {
        amountReceivedMinor: number
        paymentDate: string
        coveredDates?: string[]
    },
) {
    const quote = quotePayment(
        loan,
        installments,
        input.amountReceivedMinor,
        input.paymentDate,
        input.coveredDates,
    )
    const latestCoveredDate = input.coveredDates
        ? quote.allocations
              .map((entry) => entry.dueDate)
              .toSorted()
              .at(-1)
        : undefined
    const { loanCollectionPass } = ctx.get('dbSchema')
    const recorded =
        loan.paymentFrequency === 'DAILY'
            ? await ctx
                  .get('dbClient')
                  .select({
                      passDate: loanCollectionPass.passDate,
                      installmentId: loanCollectionPass.loanInstallmentId,
                  })
                  .from(loanCollectionPass)
                  .where(
                      and(
                          eq(
                              loanCollectionPass.organizationId,
                              getActiveOrganizationId(ctx),
                          ),
                          eq(loanCollectionPass.loanId, loan.id),
                      ),
                  )
            : []
    const recordedDates = new Set(recorded.map((entry) => entry.passDate))
    const passedInstallments =
        latestCoveredDate && loan.paymentFrequency === 'DAILY'
            ? installments
                  .filter(
                      (item) =>
                          item.amountPaidMinor === 0 &&
                          item.status !== 'WAIVED' &&
                          item.dueDate < input.paymentDate &&
                          item.dueDate < latestCoveredDate &&
                          !input.coveredDates!.includes(item.dueDate) &&
                          !recordedDates.has(item.dueDate),
                  )
                  .map((item) => ({ ...item, passPublicId: uuidv7() }))
            : []
    const settledIds = new Set(
        quote.allocations
            .filter((entry) => entry.amountPaidMinor >= entry.amountDueMinor)
            .map(
                (entry) =>
                    installments.find(
                        (item) =>
                            item.publicId === entry.loanInstallmentPublicId,
                    )!.id,
            ),
    )
    const recoveredPassDays = Math.min(
        loan.passDays,
        recorded.filter((entry) => settledIds.has(entry.installmentId)).length,
    )
    const passDayAdjustment = passedInstallments.length - recoveredPassDays
    return {
        ...quote,
        passedInstallments,
        passDates: passedInstallments.map((item) => item.dueDate),
        additionalPassDays: passedInstallments.length,
        recoveredPassDays,
        termDayAdjustment: 0,
        passDays: loan.passDays + passDayAdjustment,
        expectedCompletionDate: loan.expectedCompletionDate,
    }
}

function assertPaymentPolicy(
    settings: TRuntimeSystemSettings,
    loan: TPaymentLoan,
    quote: ReturnType<typeof quotePayment>,
    paymentDate: string,
) {
    if (!settings.enabledPaymentFrequencies.includes(loan.paymentFrequency)) {
        throw new AppError(paymentFrequencyDisabled)
    }
    if (
        quote.allocations.some(
            (entry) => entry.amountPaidMinor < entry.amountDueMinor,
        )
    ) {
        throw new AppError(partialPaymentDisabled)
    }
    if (quote.unallocatedMinor > 0) throw new AppError(excessPaymentDisabled)
    if (
        !settings.allowAdvancePayments &&
        quote.allocations.some((allocation) => allocation.dueDate > paymentDate)
    ) {
        throw new AppError(advancePaymentDisabled)
    }
}

function paymentOutput(
    payment: {
        actualOutstandingBalanceAfterPaymentMinor: number
        amountAllocatedMinor: number
        amountReceivedMinor: number
        unallocatedMinor: number
        borrowerPublicId: string
        completedInstallmentsAfterPayment: number
        loanPublicId: string
        notes: string | null
        partialPaymentCreditAfterPaymentMinor: number
        paymentDate: string
        paymentMethod: string
        paymentNumber: string
        paymentTypeSnapshot: 'DAILY' | 'MONTHLY' | 'WEEKLY'
        publicId: string
        referenceNumber: string | null
        remainingInstallmentsAfterPayment: number
        status: 'POSTED' | 'REVERSED'
    },
    allocations: {
        allocatedAmountMinor: number
        amountDueMinor: number
        amountPaidMinor: number
        dueDate: string
        installmentNumber: number
        loanInstallmentPublicId: string
        status: TInstallment['status']
    }[],
) {
    return { ...payment, allocations }
}

export const paymentsRoute = new Hono<THonoInstance>()
    .post(
        '/pass',
        tenantGuard,
        validateRequest('json', paymentValidator.loanPassInputSchema),
        async (ctx) => {
            const input = ctx.req.valid('json')
            await assertPaymentScope(ctx, input.loanPublicId)
            const replay = await readLoanPassReplay(ctx, input.idempotencyKey)
            if (replay) {
                if (
                    replay.loan.publicId !== input.loanPublicId ||
                    replay.loanInstallmentPublicId !==
                        input.loanInstallmentPublicId
                ) {
                    throw new AppError(loanPassIdempotencyConflict)
                }
                return apiResponseOkWrapper(ctx, {
                    data: loanPassOutput(replay.loan),
                })
            }

            const loan = await readPaymentLoan(ctx, input.loanPublicId)
            if (
                !loan ||
                ![
                    'ACTIVE',
                    'OVERDUE',
                ].includes(loan.status)
            ) {
                throw new AppError(loanNotCollectible)
            }
            if (loan.paymentFrequency !== 'DAILY') {
                throw new AppError(loanPassDailyOnly)
            }

            const organizationId = getActiveOrganizationId(ctx)
            const actorId = ctx.get('user')!.id
            const { loanInstallment } = ctx.get('dbSchema')
            const [installment] = await ctx
                .get('dbClient')
                .select({
                    dueDate: loanInstallment.dueDate,
                    id: loanInstallment.id,
                    installmentNumber: loanInstallment.installmentNumber,
                    status: installmentStatusSql(),
                })
                .from(loanInstallment)
                .where(
                    and(
                        eq(loanInstallment.organizationId, organizationId),
                        eq(loanInstallment.loanId, loan.id),
                        eq(
                            loanInstallment.publicId,
                            input.loanInstallmentPublicId,
                        ),
                    ),
                )
                .limit(1)
            if (
                !installment ||
                installment.status !== 'UPCOMING' ||
                installment.dueDate < currentManilaDate()
            ) {
                throw new AppError(loanPassConflict)
            }

            const expectedCompletionDate = loan.expectedCompletionDate
            const now = Date.now()
            const passPublicId = uuidv7()
            const auditData = auditTrailLogger.prepare({
                action: 'create',
                component: 'payment',
                description: 'Loan collection passed',
                records: [
                    {
                        table: 'loan_collection_pass',
                        id: passPublicId,
                        newData: { passDate: installment.dueDate },
                    },
                    {
                        table: 'loan',
                        id: loan.publicId,
                        oldData: {
                            expectedCompletionDate: loan.expectedCompletionDate,
                            passDays: loan.passDays,
                        },
                        newData: {
                            expectedCompletionDate,
                            passDays: loan.passDays + 1,
                        },
                    },
                ],
            })
            const database = ctx.get('dbClient').$client
            const results = await database.batch([
                database
                    .prepare(
                        `UPDATE loan
                         SET expected_completion_date = ?, passed_days = ?,
                             updated_by_user_id = ?, updated_at = ?
                         WHERE organization_id = ? AND id = ?
                           AND status IN ('ACTIVE', 'OVERDUE')
                           AND passed_days = ? AND expected_completion_date = ?
                           AND EXISTS (
                               SELECT 1 FROM loan_installment
                               WHERE organization_id = ? AND id = ? AND loan_id = ?
                                 AND due_date = ? AND amount_paid_minor = 0 AND status = 'UPCOMING'
                                 AND NOT EXISTS (
                                     SELECT 1 FROM loan_collection_pass
                                     WHERE organization_id = loan_installment.organization_id
                                       AND loan_installment_id = loan_installment.id
                                 )
                           )`,
                    )
                    .bind(
                        expectedCompletionDate,
                        loan.passDays + 1,
                        actorId,
                        now,
                        organizationId,
                        loan.id,
                        loan.passDays,
                        loan.expectedCompletionDate,
                        organizationId,
                        installment.id,
                        loan.id,
                        installment.dueDate,
                    ),
                database
                    .prepare(
                        `INSERT INTO loan_collection_pass (
                             public_id, organization_id, loan_id,
                             loan_installment_id, pass_date, idempotency_key,
                             created_by_user_id, created_at, source
                         )
                         SELECT ?, ?, ?, id, ?, ?, ?, ?, 'MANUAL'
                         FROM loan_installment
                         WHERE changes() = 1 AND organization_id = ? AND id = ?
                           AND loan_id = ? AND due_date = ? AND amount_paid_minor = 0
                           AND status = 'UPCOMING'`,
                    )
                    .bind(
                        passPublicId,
                        organizationId,
                        loan.id,
                        installment.dueDate,
                        input.idempotencyKey,
                        actorId,
                        now,
                        organizationId,
                        installment.id,
                        loan.id,
                        installment.dueDate,
                    ),
                auditTrailAfterChangeStatement(ctx, auditData, database),
            ])
            if (results[1].meta.changes !== 1) {
                const replayAfterConflict = await readLoanPassReplay(
                    ctx,
                    input.idempotencyKey,
                )
                if (replayAfterConflict) {
                    if (
                        replayAfterConflict.loan.publicId !==
                            input.loanPublicId ||
                        replayAfterConflict.loanInstallmentPublicId !==
                            input.loanInstallmentPublicId
                    ) {
                        throw new AppError(loanPassIdempotencyConflict)
                    }
                    return apiResponseOkWrapper(ctx, {
                        data: loanPassOutput(replayAfterConflict.loan),
                    })
                }
                throw new AppError(loanPassConflict)
            }
            markAuditTrailRecorded(ctx)
            return apiResponseOkWrapper(ctx, {
                data: loanPassOutput({
                    ...loan,
                    expectedCompletionDate,
                    passDays: loan.passDays + 1,
                }),
            })
        },
    )
    .post(
        '/quote',
        tenantGuard,
        validateRequest('json', paymentValidator.paymentQuoteInputSchema),
        async (ctx) => {
            const input = ctx.req.valid('json')
            await assertPaymentScope(ctx, input.loanPublicId)
            const loan = await readPaymentLoan(ctx, input.loanPublicId)
            if (
                !loan ||
                ![
                    'ACTIVE',
                    'OVERDUE',
                ].includes(loan.status)
            ) {
                throw new AppError(loanNotCollectible)
            }
            const installments = await readInstallments(ctx, loan.id)
            const settings = await readRuntimeSystemSettings(ctx)
            const { passedInstallments: _passedInstallments, ...quote } =
                await quotePaymentWithPass(ctx, loan, installments, input)
            assertPaymentPolicy(settings, loan, quote, input.paymentDate)
            return apiResponseOkWrapper(ctx, {
                data: quote,
            })
        },
    )
    .post(
        '/create',
        tenantGuard,
        validateRequest('json', paymentValidator.paymentCreateInputSchema),
        async (ctx) => {
            const input = ctx.req.valid('json')
            await assertPaymentScope(ctx, input.loanPublicId)
            const organizationId = getActiveOrganizationId(ctx)
            const actorId = ctx.get('user')!.id
            const db = ctx.get('dbClient')
            const fingerprint = await paymentRequestFingerprint(input)
            const replay = await readCreationReplay(ctx, input, fingerprint)
            if (replay) return apiResponseOkWrapper(ctx, { data: replay })

            const loan = await readPaymentLoan(ctx, input.loanPublicId)
            if (
                !loan ||
                ![
                    'ACTIVE',
                    'OVERDUE',
                ].includes(loan.status)
            ) {
                throw new AppError(loanNotCollectible)
            }
            const { companyFund } = ctx.get('dbSchema')
            const [fund] = await db
                .select({ id: companyFund.id })
                .from(companyFund)
                .where(
                    and(
                        eq(companyFund.organizationId, organizationId),
                        eq(companyFund.isPrimary, true),
                    ),
                )
                .limit(1)
            if (!fund) throw new AppError(primaryFundRequired)
            const installments = await readInstallments(ctx, loan.id)
            const settings = await readRuntimeSystemSettings(ctx)
            const quote = await quotePaymentWithPass(
                ctx,
                loan,
                installments,
                input,
            )
            assertPaymentPolicy(settings, loan, quote, input.paymentDate)
            if (quote.amountAllocatedMinor === 0) {
                throw new AppError(loanNotCollectible)
            }
            const { capitalTransaction } = ctx.get('dbSchema')
            const [principalLedger] = await db
                .select({
                    collectedMinor: sql<number>`COALESCE(SUM(CASE WHEN ${capitalTransaction.direction} = 'IN' THEN ${capitalTransaction.amountMinor} ELSE -${capitalTransaction.amountMinor} END), 0)`,
                })
                .from(capitalTransaction)
                .where(
                    and(
                        eq(capitalTransaction.organizationId, organizationId),
                        eq(capitalTransaction.loanId, loan.id),
                        eq(
                            capitalTransaction.transactionType,
                            'PRINCIPAL_COLLECTION',
                        ),
                    ),
                )
            const principalCollectionMinor = Math.min(
                quote.amountAllocatedMinor,
                Math.max(
                    0,
                    loan.principalAmountMinor - principalLedger!.collectedMinor,
                ),
            )
            const interestCollectionMinor =
                quote.amountAllocatedMinor - principalCollectionMinor
            const publicId = uuidv7()
            const paymentNumber = `PAY-${publicId}`
            const referenceNumber =
                input.paymentMethod === 'CASH'
                    ? paymentNumber
                    : input.referenceNumber!.trim()
            const database = db.$client
            const installmentsAfterPayment = installments.map((installment) => {
                const allocation = quote.allocations.find(
                    (entry) =>
                        entry.loanInstallmentPublicId === installment.publicId,
                )
                return allocation
                    ? {
                          ...installment,
                          amountPaidMinor: allocation.amountPaidMinor,
                          status: allocation.status,
                      }
                    : installment
            })
            const missedInstallmentCount = countMissedInstallments(
                installmentsAfterPayment,
                input.paymentDate,
                loan.paymentFrequency,
            )
            const calculatedTag = classifyBorrowerPaymentTag(
                missedInstallmentCount,
                loan.paymentFrequency,
                settings.borrowerTagPolicy,
            )
            const now = Date.now()
            const receiptRecord: TPaymentRecord = {
                allocations: quote.allocations,
                actualOutstandingBalanceAfterPaymentMinor:
                    quote.actualOutstandingBalanceAfterPaymentMinor,
                amountAllocatedMinor: quote.amountAllocatedMinor,
                amountReceivedMinor: quote.amountReceivedMinor,
                unallocatedMinor: quote.unallocatedMinor,
                borrowerPublicId: loan.borrowerPublicId,
                completedInstallmentsAfterPayment:
                    quote.completedInstallmentsAfterPayment,
                loanPublicId: loan.publicId,
                notes: input.notes ?? null,
                partialPaymentCreditAfterPaymentMinor:
                    quote.partialPaymentCreditAfterPaymentMinor,
                paymentDate: input.paymentDate,
                paymentMethod: input.paymentMethod,
                paymentNumber,
                paymentTypeSnapshot: loan.paymentFrequency,
                publicId,
                referenceNumber,
                remainingInstallmentsAfterPayment:
                    quote.remainingInstallmentsAfterPayment,
                status: 'POSTED',
            }
            const datedPayments = planDatedPayments(
                receiptRecord,
                installments,
                principalCollectionMinor,
            )
            const receiptResponse: TPaymentReceipt = {
                ...receiptRecord,
                payments: datedPayments.map((entry) => entry.payment),
            }
            const auditData = auditTrailLogger.prepare({
                action: 'create',
                component: 'payment',
                description:
                    datedPayments.length > 1
                        ? 'Collection receipt and individual payments recorded'
                        : 'Payment received',
                records: [
                    {
                        table: 'payment',
                        id: publicId,
                        newData: {
                            amountAllocatedMinor: quote.amountAllocatedMinor,
                            amountReceivedMinor: quote.amountReceivedMinor,
                            unallocatedMinor: quote.unallocatedMinor,
                            paymentDate: input.paymentDate,
                            paymentMethod: input.paymentMethod,
                            paymentNumber,
                            status: 'POSTED',
                        },
                    },
                    {
                        table: 'loan',
                        id: loan.publicId,
                        oldData: {
                            expectedCompletionDate: loan.expectedCompletionDate,
                            passDays: loan.passDays,
                            actualOutstandingBalanceMinor:
                                loan.actualOutstandingBalanceMinor,
                            status: loan.status,
                        },
                        newData: {
                            expectedCompletionDate:
                                quote.expectedCompletionDate,
                            passDays: quote.passDays,
                            actualOutstandingBalanceMinor:
                                quote.actualOutstandingBalanceAfterPaymentMinor,
                            status: quote.nextLoanStatus,
                        },
                    },
                    ...(datedPayments.length > 1
                        ? datedPayments.map(({ payment: child }) => ({
                              table: 'payment',
                              id: child.publicId,
                              newData: {
                                  paymentNumber: child.paymentNumber,
                                  amountAllocatedMinor:
                                      child.amountAllocatedMinor,
                                  amountReceivedMinor:
                                      child.amountReceivedMinor,
                                  paymentDate: child.paymentDate,
                                  paymentMethod: child.paymentMethod,
                                  status: child.status,
                              },
                          }))
                        : []),
                    ...quote.passedInstallments.map((installment) => ({
                        table: 'loan_collection_pass',
                        id: installment.passPublicId,
                        newData: { passDate: installment.dueDate },
                    })),
                ],
            })
            const statements = [
                database
                    .prepare(
                        `UPDATE loan
                         SET total_amount_paid_minor = ?, completed_installment_count = ?,
                             partial_payment_credit_minor = ?, actual_outstanding_balance_minor = ?,
                             status = ?, updated_by_user_id = ?, updated_at = ?,
                             passed_days = ?, expected_completion_date = ?
                         WHERE organization_id = ? AND id = ? AND status IN ('ACTIVE', 'OVERDUE')
                           AND total_amount_paid_minor = ? AND actual_outstanding_balance_minor = ?
                           AND passed_days = ? AND expected_completion_date = ?`,
                    )
                    .bind(
                        loan.totalAmountPaidMinor + quote.amountAllocatedMinor,
                        quote.completedInstallmentsAfterPayment,
                        quote.partialPaymentCreditAfterPaymentMinor,
                        quote.actualOutstandingBalanceAfterPaymentMinor,
                        quote.nextLoanStatus,
                        actorId,
                        now,
                        quote.passDays,
                        quote.expectedCompletionDate,
                        organizationId,
                        loan.id,
                        loan.totalAmountPaidMinor,
                        loan.actualOutstandingBalanceMinor,
                        loan.passDays,
                        loan.expectedCompletionDate,
                    ),
                database
                    .prepare(
                        `INSERT INTO payment (
                            public_id, organization_id, payment_number, borrower_id, loan_id,
                            amount_received_minor, amount_allocated_minor, unallocated_minor,
                            payment_date, payment_type_snapshot, payment_method, reference_number,
                            notes, partial_payment_credit_after_payment_minor,
                            completed_installments_after_payment,
                            remaining_installments_after_payment,
                            actual_outstanding_balance_after_payment_minor, status, idempotency_key,
                            created_by_user_id, created_at
                         ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'POSTED', ?, ?, ?
                           WHERE changes() = 1`,
                    )
                    .bind(
                        publicId,
                        organizationId,
                        paymentNumber,
                        loan.borrowerId,
                        loan.id,
                        quote.amountReceivedMinor,
                        quote.amountAllocatedMinor,
                        quote.unallocatedMinor,
                        input.paymentDate,
                        loan.paymentFrequency,
                        input.paymentMethod,
                        referenceNumber,
                        input.notes ?? null,
                        quote.partialPaymentCreditAfterPaymentMinor,
                        quote.completedInstallmentsAfterPayment,
                        quote.remainingInstallmentsAfterPayment,
                        quote.actualOutstandingBalanceAfterPaymentMinor,
                        input.idempotencyKey,
                        actorId,
                        now,
                    ),
                auditTrailAfterChangeStatement(ctx, auditData, database),
                ...quote.passedInstallments.map((installment) =>
                    database
                        .prepare(
                            `INSERT INTO loan_collection_pass (
                         public_id, organization_id, loan_id, loan_installment_id,
                         pass_date, idempotency_key, created_by_user_id, created_at, source
                     ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, 'PAYMENT'
                       WHERE EXISTS (SELECT 1 FROM payment WHERE organization_id = ? AND public_id = ?)`,
                        )
                        .bind(
                            installment.passPublicId,
                            organizationId,
                            loan.id,
                            installment.id,
                            installment.dueDate,
                            uuidv7(),
                            actorId,
                            now,
                            organizationId,
                            publicId,
                        ),
                ),
                ...quote.allocations.flatMap((allocation) => {
                    const installment = installments.find(
                        (entry) =>
                            entry.publicId ===
                            allocation.loanInstallmentPublicId,
                    )!
                    return [
                        database
                            .prepare(
                                `UPDATE loan_installment
                                 SET amount_paid_minor = ?, status = ?, paid_at = ?
                                 WHERE organization_id = ? AND id = ? AND amount_paid_minor = ?
                                   AND EXISTS (SELECT 1 FROM payment WHERE organization_id = ? AND public_id = ?)`,
                            )
                            .bind(
                                allocation.amountPaidMinor,
                                allocation.status,
                                now,
                                organizationId,
                                installment.id,
                                installment.amountPaidMinor,
                                organizationId,
                                publicId,
                            ),
                        database
                            .prepare(
                                `INSERT INTO payment_allocation (
                                    organization_id, payment_id, loan_installment_id,
                                    allocated_amount_minor, amount_paid_before_minor,
                                    status_before, paid_at_before, created_at
                                 ) SELECT ?, payment.id, ?, ?, ?, ?, ?, ?
                                   FROM payment WHERE payment.organization_id = ? AND payment.public_id = ?`,
                            )
                            .bind(
                                organizationId,
                                installment.id,
                                allocation.allocatedAmountMinor,
                                installment.amountPaidMinor,
                                installment.status,
                                installment.paidAt
                                    ? installment.paidAt.getTime()
                                    : null,
                                now,
                                organizationId,
                                publicId,
                            ),
                    ]
                }),
                ...individualPaymentStatements({
                    database,
                    organizationId,
                    receipt: receiptResponse,
                    dated: datedPayments,
                    fingerprint,
                    borrowerId: loan.borrowerId,
                    loanId: loan.id,
                    actorId,
                    now,
                }),
                ...borrowerTagRecalculationStatements({
                    actorId,
                    borrowerId: loan.borrowerId,
                    calculatedTag,
                    database,
                    enabled: settings.borrowerTagPolicy.automaticTaggingEnabled,
                    historyPublicId: uuidv7(),
                    now,
                    organizationId,
                    guardPaymentPublicId: publicId,
                }),
                database
                    .prepare(
                        `INSERT INTO cash_transaction (
                            public_id, organization_id, transaction_number, transaction_type,
                            direction, borrower_id, loan_id, payment_id, amount_minor, transaction_at,
                            idempotency_key, notes, created_by_user_id, created_at
                         ) SELECT ?, ?, ?, 'PAYMENT_RECEIVED', 'CASH_IN', ?, ?, payment.id, ?, ?, ?, ?, ?, ?
                           FROM payment WHERE payment.organization_id = ? AND payment.public_id = ?`,
                    )
                    .bind(
                        uuidv7(),
                        organizationId,
                        `CASH-${paymentNumber}`,
                        loan.borrowerId,
                        loan.id,
                        quote.amountReceivedMinor,
                        Date.now(),
                        input.idempotencyKey,
                        input.notes ?? null,
                        actorId,
                        Date.now(),
                        organizationId,
                        publicId,
                    ),
                ...(principalCollectionMinor > 0
                    ? [
                          database
                              .prepare(
                                  `INSERT INTO capital_transaction (
                                       public_id, organization_id, company_fund_id, transaction_number,
                                       transaction_type, direction, amount_minor, loan_id, payment_id,
                                       cash_transaction_id, transaction_at, created_by_user_id
                                   ) SELECT ?, ?, fund.id, ?, 'PRINCIPAL_COLLECTION', 'IN', ?, loan.id,
                                            payment.id, cash.id, ?, ?
                                       FROM company_fund AS fund
                                       INNER JOIN payment
                                         ON payment.organization_id = fund.organization_id
                                       INNER JOIN loan
                                         ON loan.organization_id = payment.organization_id
                                        AND loan.id = payment.loan_id
                                       INNER JOIN cash_transaction AS cash
                                         ON cash.organization_id = payment.organization_id
                                        AND cash.payment_id = payment.id
                                        AND cash.transaction_type = 'PAYMENT_RECEIVED'
                                      WHERE fund.organization_id = ? AND fund.is_primary = TRUE
                                        AND payment.public_id = ?`,
                              )
                              .bind(
                                  uuidv7(),
                                  organizationId,
                                  `CAP-PRI-${paymentNumber}`,
                                  principalCollectionMinor,
                                  Date.now(),
                                  actorId,
                                  organizationId,
                                  publicId,
                              ),
                      ]
                    : []),
                ...(interestCollectionMinor > 0
                    ? [
                          database
                              .prepare(
                                  `INSERT INTO capital_transaction (
                                       public_id, organization_id, company_fund_id, transaction_number,
                                       transaction_type, direction, amount_minor, loan_id, payment_id,
                                       cash_transaction_id, transaction_at, created_by_user_id
                                   ) SELECT ?, ?, fund.id, ?, 'INTEREST_COLLECTION', 'IN', ?, loan.id,
                                            payment.id, cash.id, ?, ?
                                       FROM company_fund AS fund
                                       INNER JOIN payment
                                         ON payment.organization_id = fund.organization_id
                                       INNER JOIN loan
                                         ON loan.organization_id = payment.organization_id
                                        AND loan.id = payment.loan_id
                                       INNER JOIN cash_transaction AS cash
                                         ON cash.organization_id = payment.organization_id
                                        AND cash.payment_id = payment.id
                                        AND cash.transaction_type = 'PAYMENT_RECEIVED'
                                      WHERE fund.organization_id = ? AND fund.is_primary = TRUE
                                        AND payment.public_id = ?`,
                              )
                              .bind(
                                  uuidv7(),
                                  organizationId,
                                  `CAP-INT-${paymentNumber}`,
                                  interestCollectionMinor,
                                  Date.now(),
                                  actorId,
                                  organizationId,
                                  publicId,
                              ),
                      ]
                    : []),
            ]
            let results: D1Result[]
            try {
                results = await database.batch(statements)
            } catch (error) {
                const existing = await readCreationReplay(
                    ctx,
                    input,
                    fingerprint,
                )
                if (existing)
                    return apiResponseOkWrapper(ctx, { data: existing })
                throw error
            }
            if (results[1].meta.changes !== 1) {
                const existing = await readCreationReplay(
                    ctx,
                    input,
                    fingerprint,
                )
                if (existing)
                    return apiResponseOkWrapper(ctx, { data: existing })
                throw new AppError(paymentWriteConflict)
            }
            markAuditTrailRecorded(ctx)
            return apiResponseOkWrapper(ctx, {
                data: receiptResponse,
                status: 201,
            })
        },
    )
    .post(
        '/:publicId/reverse',
        tenantGuard,
        privilegedGuard,
        validateRequest('param', paymentValidator.paymentPublicIdInputSchema),
        validateRequest('json', paymentValidator.paymentReverseInputSchema),
        async (ctx) => {
            const { publicId } = ctx.req.valid('param')
            const input = ctx.req.valid('json')
            await reversePayment(ctx, publicId, input.reason)
            const response = await readPayment(ctx, publicId)
            if (!response) throw new AppError(paymentNotFound)
            return apiResponseOkWrapper(ctx, { data: response })
        },
    )
    .on(
        'QUERY',
        '/readMany',
        tenantGuard,
        validateRequest('json', paymentValidator.paymentReadManyInputSchema),
        async (ctx) => {
            const input = ctx.req.valid('json')
            assertPaymentReadRole(ctx)
            const { borrower, loan, payment } = ctx.get('dbSchema')
            const { borrowerPublicId, loanPublicId, status } = input.filters
            const coveredDate = sql<string>`COALESCE((
                SELECT MAX(installment.due_date)
                FROM payment_allocation AS allocation
                INNER JOIN loan_installment AS installment
                    ON installment.organization_id = allocation.organization_id
                   AND installment.id = allocation.loan_installment_id
                WHERE allocation.organization_id = ${payment.organizationId}
                  AND allocation.payment_id = ${payment.id}
            ), ${payment.paymentDate})`
            const where = and(
                eq(payment.organizationId, getActiveOrganizationId(ctx)),
                sql`${sql.raw(individualPaymentPredicate)}`,
                ...(borrowerPublicId
                    ? [eq(borrower.publicId, borrowerPublicId)]
                    : []),
                ...(loanPublicId ? [eq(loan.publicId, loanPublicId)] : []),
                ...(status ? [eq(payment.status, status)] : []),
            )
            const [
                [count],
                records,
            ] = await ctx.get('dbClient').batch([
                ctx
                    .get('dbClient')
                    .select({ count: countFn(payment.id) })
                    .from(payment)
                    .innerJoin(
                        borrower,
                        and(
                            eq(borrower.organizationId, payment.organizationId),
                            eq(borrower.id, payment.borrowerId),
                        ),
                    )
                    .innerJoin(
                        loan,
                        and(
                            eq(loan.organizationId, payment.organizationId),
                            eq(loan.id, payment.loanId),
                        ),
                    )
                    .where(where),
                ctx
                    .get('dbClient')
                    .select(paymentSelection(ctx))
                    .from(payment)
                    .innerJoin(
                        borrower,
                        and(
                            eq(borrower.organizationId, payment.organizationId),
                            eq(borrower.id, payment.borrowerId),
                        ),
                    )
                    .innerJoin(
                        loan,
                        and(
                            eq(loan.organizationId, payment.organizationId),
                            eq(loan.id, payment.loanId),
                        ),
                    )
                    .where(where)
                    .orderBy(
                        input.sortOrder === 'asc'
                            ? asc(coveredDate)
                            : desc(coveredDate),
                        input.sortOrder === 'asc'
                            ? asc(payment.createdAt)
                            : desc(payment.createdAt),
                        input.sortOrder === 'asc'
                            ? asc(payment.id)
                            : desc(payment.id),
                    )
                    .limit(input.limit)
                    .offset(input.offset),
            ])
            const allocationsByPayment = await readPaymentAllocations(
                ctx,
                records.map((record) => record.id),
            )
            const data = records.map(({ id, ...record }) =>
                paymentOutput(record, allocationsByPayment.get(id) ?? []),
            )
            return apiResponsePaginatedOkWrapper(ctx, {
                count: count.count,
                data,
                limit: input.limit,
                offset: input.offset,
            })
        },
    )

async function readCreationReplay(
    ctx: Parameters<typeof getActiveOrganizationId>[0],
    input: paymentValidator.TPaymentCreateInput,
    fingerprint: string,
): Promise<TPaymentReceipt | null> {
    const { payment, paymentReceipt, paymentReceiptItem } = ctx.get('dbSchema')
    const organizationId = getActiveOrganizationId(ctx)
    const [record] = await ctx
        .get('dbClient')
        .select({ id: payment.id, publicId: payment.publicId })
        .from(payment)
        .where(
            and(
                eq(payment.organizationId, organizationId),
                eq(payment.idempotencyKey, input.idempotencyKey),
            ),
        )
        .limit(1)
    if (!record) return null
    const [receipt] = await ctx
        .get('dbClient')
        .select()
        .from(paymentReceipt)
        .where(
            and(
                eq(paymentReceipt.organizationId, organizationId),
                eq(paymentReceipt.paymentId, record.id),
            ),
        )
        .limit(1)
    if (
        receipt?.requestFingerprint &&
        receipt.requestFingerprint !== fingerprint
    )
        throw new AppError(paymentIdempotencyConflict)
    if (receipt?.responseJson) {
        const parsed = paymentValidator.paymentCreateOutputSchema.parse(
            JSON.parse(receipt.responseJson),
        )
        if (!parsed.success) throw new AppError(paymentWriteConflict)
        return parsed.data
    }
    const original = await readPayment(ctx, record.publicId)
    if (!original) throw new AppError(paymentWriteConflict)
    if (
        original.loanPublicId !== input.loanPublicId ||
        original.amountReceivedMinor !== input.amountReceivedMinor ||
        original.paymentDate !== input.paymentDate ||
        original.paymentMethod !== input.paymentMethod ||
        original.notes !== (input.notes ?? null) ||
        (input.paymentMethod !== 'CASH' &&
            original.referenceNumber !== input.referenceNumber?.trim()) ||
        (input.coveredDates &&
            input.coveredDates.toSorted().join(',') !==
                [...new Set(original.allocations.map((item) => item.dueDate))]
                    .toSorted()
                    .join(','))
    ) {
        throw new AppError(paymentIdempotencyConflict)
    }
    const children = await ctx
        .get('dbClient')
        .select({ publicId: payment.publicId })
        .from(paymentReceiptItem)
        .innerJoin(
            payment,
            and(
                eq(payment.organizationId, paymentReceiptItem.organizationId),
                eq(payment.id, paymentReceiptItem.paymentId),
            ),
        )
        .where(
            and(
                eq(paymentReceiptItem.organizationId, organizationId),
                eq(paymentReceiptItem.receiptPaymentId, record.id),
            ),
        )
        .orderBy(asc(paymentReceiptItem.position))
    const dated = await Promise.all(
        children.map((child) => readPayment(ctx, child.publicId)),
    )
    if (dated.some((child) => child === null))
        throw new AppError(paymentWriteConflict)
    return {
        ...original,
        payments:
            dated.length > 0
                ? dated.filter((child) => child !== null)
                : [original],
    }
}

function paymentSelection(ctx: Parameters<typeof getActiveOrganizationId>[0]) {
    const { borrower, loan, payment } = ctx.get('dbSchema')
    // Keep joined public IDs distinct when D1 maps batch results.
    return {
        actualOutstandingBalanceAfterPaymentMinor:
            payment.actualOutstandingBalanceAfterPaymentMinor,
        amountAllocatedMinor: payment.amountAllocatedMinor,
        amountReceivedMinor: payment.amountReceivedMinor,
        unallocatedMinor: payment.unallocatedMinor,
        borrowerPublicId: sql<string>`${borrower.publicId}`.as(
            'borrower_public_id',
        ),
        completedInstallmentsAfterPayment:
            payment.completedInstallmentsAfterPayment,
        id: payment.id,
        loanPublicId: sql<string>`${loan.publicId}`.as('loan_public_id'),
        notes: payment.notes,
        partialPaymentCreditAfterPaymentMinor:
            payment.partialPaymentCreditAfterPaymentMinor,
        paymentDate: payment.paymentDate,
        paymentMethod: payment.paymentMethod,
        paymentNumber: payment.paymentNumber,
        paymentTypeSnapshot: payment.paymentTypeSnapshot,
        publicId: payment.publicId,
        referenceNumber: payment.referenceNumber,
        remainingInstallmentsAfterPayment:
            payment.remainingInstallmentsAfterPayment,
        status: payment.status,
    }
}

async function readPaymentAllocations(
    ctx: Parameters<typeof getActiveOrganizationId>[0],
    paymentIds: number[],
) {
    const grouped = new Map<number, Parameters<typeof paymentOutput>[1]>()
    if (paymentIds.length === 0) return grouped
    const { loanInstallment, paymentAllocation } = ctx.get('dbSchema')
    // D1 allows 100 bound parameters; reserve one for organizationId.
    const idsPerQuery = 99
    const [
        first,
        ...remaining
    ] = Array.from(
        { length: Math.ceil(paymentIds.length / idsPerQuery) },
        (_, index) =>
            ctx
                .get('dbClient')
                .select({
                    paymentId: paymentAllocation.paymentId,
                    allocatedAmountMinor:
                        paymentAllocation.allocatedAmountMinor,
                    amountDueMinor: loanInstallment.amountDueMinor,
                    amountPaidMinor: loanInstallment.amountPaidMinor,
                    dueDate: loanInstallment.dueDate,
                    installmentNumber: loanInstallment.installmentNumber,
                    loanInstallmentPublicId: loanInstallment.publicId,
                    status: loanInstallment.status,
                })
                .from(paymentAllocation)
                .innerJoin(
                    loanInstallment,
                    and(
                        eq(
                            loanInstallment.organizationId,
                            paymentAllocation.organizationId,
                        ),
                        eq(
                            loanInstallment.id,
                            paymentAllocation.loanInstallmentId,
                        ),
                    ),
                )
                .where(
                    and(
                        eq(
                            paymentAllocation.organizationId,
                            getActiveOrganizationId(ctx),
                        ),
                        inArray(
                            paymentAllocation.paymentId,
                            paymentIds.slice(
                                index * idsPerQuery,
                                (index + 1) * idsPerQuery,
                            ),
                        ),
                    ),
                )
                .orderBy(
                    asc(paymentAllocation.paymentId),
                    asc(loanInstallment.installmentNumber),
                ),
    )
    const batches = await ctx.get('dbClient').batch([
        first!,
        ...remaining,
    ])
    for (const { paymentId, ...allocation } of batches.flat()) {
        const allocations = grouped.get(paymentId)
        if (allocations) allocations.push(allocation)
        else grouped.set(paymentId, [allocation])
    }
    return grouped
}

async function readPayment(
    ctx: Parameters<typeof getActiveOrganizationId>[0],
    publicId: string,
) {
    const { borrower, loan, payment } = ctx.get('dbSchema')
    const [record] = await ctx
        .get('dbClient')
        .select(paymentSelection(ctx))
        .from(payment)
        .innerJoin(
            borrower,
            and(
                eq(borrower.organizationId, payment.organizationId),
                eq(borrower.id, payment.borrowerId),
            ),
        )
        .innerJoin(
            loan,
            and(
                eq(loan.organizationId, payment.organizationId),
                eq(loan.id, payment.loanId),
            ),
        )
        .where(
            and(
                eq(payment.organizationId, getActiveOrganizationId(ctx)),
                eq(payment.publicId, publicId),
            ),
        )
        .limit(1)
    if (!record) return null
    const allocations =
        (await readPaymentAllocations(ctx, [record.id])).get(record.id) ?? []
    const { id: _id, ...safeRecord } = record
    return paymentOutput(
        safeRecord as Parameters<typeof paymentOutput>[0],
        allocations as Parameters<typeof paymentOutput>[1],
    )
}

async function reversePayment(
    ctx: Parameters<typeof getActiveOrganizationId>[0],
    publicId: string,
    reason: string,
) {
    const {
        payment,
        paymentAllocation,
        paymentReceiptItem,
        capitalTransaction,
    } = ctx.get('dbSchema')
    const organizationId = getActiveOrganizationId(ctx)
    const actorId = ctx.get('user')!.id
    const [record] = await ctx
        .get('dbClient')
        .select()
        .from(payment)
        .where(
            and(
                eq(payment.organizationId, organizationId),
                eq(payment.publicId, publicId),
            ),
        )
        .limit(1)
    if (!record) throw new AppError(paymentNotFound)
    if (record.status !== 'POSTED') throw new AppError(paymentReverseConflict)
    const [receiptItem] = await ctx
        .get('dbClient')
        .select({ paymentId: paymentReceiptItem.paymentId })
        .from(paymentReceiptItem)
        .where(
            and(
                eq(paymentReceiptItem.organizationId, organizationId),
                eq(paymentReceiptItem.receiptPaymentId, record.id),
            ),
        )
        .limit(1)
    if (receiptItem) throw new AppError(receiptReversalConflict)
    const loan = await readPaymentLoan(
        ctx,
        (
            await ctx
                .get('dbClient')
                .select({ publicId: ctx.get('dbSchema').loan.publicId })
                .from(ctx.get('dbSchema').loan)
                .where(
                    and(
                        eq(
                            ctx.get('dbSchema').loan.organizationId,
                            organizationId,
                        ),
                        eq(ctx.get('dbSchema').loan.id, record.loanId),
                    ),
                )
                .limit(1)
        )[0]?.publicId ?? '',
    )
    if (!loan) throw new AppError(paymentNotFound)
    if (
        ![
            'ACTIVE',
            'OVERDUE',
            'FULLY_PAID',
        ].includes(loan.status)
    )
        throw new AppError(paymentReverseConflict)
    const { companyFund } = ctx.get('dbSchema')
    const [fund] = await ctx
        .get('dbClient')
        .select({ id: companyFund.id })
        .from(companyFund)
        .where(
            and(
                eq(companyFund.organizationId, organizationId),
                eq(companyFund.isPrimary, true),
            ),
        )
        .limit(1)
    if (!fund) throw new AppError(primaryFundRequired)
    const allocations = await ctx
        .get('dbClient')
        .select({
            allocatedAmountMinor: paymentAllocation.allocatedAmountMinor,
            allocationSequence: sql<number>`${sql.raw(paymentAllocationSequence)}`,
            amountPaidBeforeMinor: paymentAllocation.amountPaidBeforeMinor,
            loanInstallmentId: paymentAllocation.loanInstallmentId,
            paidAtBefore: paymentAllocation.paidAtBefore,
            statusBefore: paymentAllocation.statusBefore,
        })
        .from(paymentAllocation)
        .where(
            and(
                eq(paymentAllocation.organizationId, organizationId),
                eq(paymentAllocation.paymentId, record.id),
            ),
        )
    if (allocations.length > 0) {
        const [laterAllocation] = await ctx
            .get('dbClient')
            .select({ id: paymentAllocation.id })
            .from(paymentAllocation)
            .innerJoin(
                payment,
                and(
                    eq(
                        payment.organizationId,
                        paymentAllocation.organizationId,
                    ),
                    eq(payment.id, paymentAllocation.paymentId),
                ),
            )
            .where(
                and(
                    eq(paymentAllocation.organizationId, organizationId),
                    or(
                        ...allocations.map((allocation) =>
                            and(
                                eq(
                                    paymentAllocation.loanInstallmentId,
                                    allocation.loanInstallmentId,
                                ),
                                gt(
                                    sql<number>`${sql.raw(paymentAllocationSequence)}`,
                                    allocation.allocationSequence,
                                ),
                            ),
                        ),
                    ),
                    eq(payment.status, 'POSTED'),
                    sql`${sql.raw(individualPaymentPredicate)}`,
                ),
            )
            .limit(1)
        if (laterAllocation) throw new AppError(paymentReverseConflict)
    }
    const currentInstallments = await readInstallments(ctx, loan.id)
    if (
        allocations.some(
            (allocation) =>
                currentInstallments.find(
                    (item) => item.id === allocation.loanInstallmentId,
                )?.amountPaidMinor !==
                allocation.amountPaidBeforeMinor +
                    allocation.allocatedAmountMinor,
        )
    ) {
        throw new AppError(paymentReverseConflict)
    }
    const allocationByInstallmentId = new Map(
        allocations.map((allocation) => [
            allocation.loanInstallmentId,
            allocation,
        ]),
    )
    const restoredInstallments = currentInstallments.map((installment) => {
        const allocation = allocationByInstallmentId.get(installment.id)
        return allocation
            ? {
                  ...installment,
                  amountPaidMinor: allocation.amountPaidBeforeMinor,
                  paidAt: allocation.paidAtBefore,
                  status: allocation.statusBefore,
              }
            : installment
    })
    const restoredCompletedInstallments = restoredInstallments.filter(
        (installment) =>
            installment.amountPaidMinor === installment.amountDueMinor,
    ).length
    const restoredPartialCredit = restoredInstallments
        .filter(
            (installment) =>
                installment.amountPaidMinor < installment.amountDueMinor,
        )
        .reduce((total, installment) => total + installment.amountPaidMinor, 0)
    const database = ctx.get('dbClient').$client
    const now = Date.now()
    const settings = await readRuntimeSystemSettings(ctx)
    const missedInstallments = countMissedInstallments(
        restoredInstallments,
        currentManilaDate(),
        loan.paymentFrequency,
    )
    const calculatedTag = classifyBorrowerPaymentTag(
        missedInstallments,
        loan.paymentFrequency,
        settings.borrowerTagPolicy,
    )
    const restoredTotal =
        loan.totalAmountPaidMinor - record.amountAllocatedMinor
    const [datedShare] = await ctx
        .get('dbClient')
        .select({
            principalMinor: paymentReceiptItem.principalAmountMinor,
            interestMinor: paymentReceiptItem.interestAmountMinor,
        })
        .from(paymentReceiptItem)
        .where(
            and(
                eq(paymentReceiptItem.organizationId, organizationId),
                eq(paymentReceiptItem.paymentId, record.id),
            ),
        )
        .limit(1)
    const originalFundEntries = datedShare
        ? []
        : await ctx
              .get('dbClient')
              .select({
                  amountMinor: capitalTransaction.amountMinor,
                  type: capitalTransaction.transactionType,
              })
              .from(capitalTransaction)
              .where(
                  and(
                      eq(capitalTransaction.organizationId, organizationId),
                      eq(capitalTransaction.paymentId, record.id),
                      eq(capitalTransaction.direction, 'IN'),
                      inArray(capitalTransaction.transactionType, [
                          'PRINCIPAL_COLLECTION',
                          'INTEREST_COLLECTION',
                      ]),
                  ),
              )
    const principalReversalMinor =
        datedShare?.principalMinor ??
        originalFundEntries
            .filter((entry) => entry.type === 'PRINCIPAL_COLLECTION')
            .reduce((total, entry) => total + entry.amountMinor, 0)
    const interestReversalMinor =
        datedShare?.interestMinor ??
        originalFundEntries
            .filter((entry) => entry.type === 'INTEREST_COLLECTION')
            .reduce((total, entry) => total + entry.amountMinor, 0)
    if (
        principalReversalMinor + interestReversalMinor !==
        record.amountAllocatedMinor
    )
        throw new AppError(paymentLedgerConflict)
    const restoredOutstanding =
        loan.actualOutstandingBalanceMinor + record.amountAllocatedMinor
    const reopenedIds = new Set(
        currentInstallments
            .filter(
                (item) =>
                    item.amountPaidMinor >= item.amountDueMinor &&
                    restoredInstallments.find(
                        (restored) => restored.id === item.id,
                    )!.amountPaidMinor < item.amountDueMinor,
            )
            .map((item) => item.id),
    )
    const { loanCollectionPass } = ctx.get('dbSchema')
    const passRecords =
        reopenedIds.size > 0
            ? await ctx
                  .get('dbClient')
                  .select({
                      installmentId: loanCollectionPass.loanInstallmentId,
                  })
                  .from(loanCollectionPass)
                  .where(
                      and(
                          eq(loanCollectionPass.organizationId, organizationId),
                          eq(loanCollectionPass.loanId, loan.id),
                          inArray(loanCollectionPass.loanInstallmentId, [
                              ...reopenedIds,
                          ]),
                      ),
                  )
            : []
    const restoredPassDays = loan.passDays + passRecords.length
    const restoredCompletionDate = loan.expectedCompletionDate
    const restoredLoanStatus =
        restoredOutstanding === 0
            ? 'FULLY_PAID'
            : missedInstallments > 0
              ? 'OVERDUE'
              : 'ACTIVE'
    const auditData = auditTrailLogger.prepare({
        action: 'update',
        component: 'payment',
        description: 'Payment reversed',
        records: [
            {
                table: 'payment',
                id: publicId,
                oldData: { status: 'POSTED' },
                newData: { status: 'REVERSED' },
            },
            {
                table: 'loan',
                id: loan.publicId,
                oldData: {
                    passDays: loan.passDays,
                    expectedCompletionDate: loan.expectedCompletionDate,
                },
                newData: {
                    passDays: restoredPassDays,
                    expectedCompletionDate: restoredCompletionDate,
                },
            },
        ],
    })
    const reversalCashTransactionPublicId = uuidv7()
    const results = await database.batch([
        database
            .prepare(
                `UPDATE loan SET total_amount_paid_minor = ?, completed_installment_count = ?, partial_payment_credit_minor = ?, actual_outstanding_balance_minor = ?, status = ?, updated_by_user_id = ?, updated_at = ?, passed_days = ?, expected_completion_date = ? WHERE organization_id = ? AND id = ? AND total_amount_paid_minor = ? AND actual_outstanding_balance_minor = ? AND passed_days = ? AND expected_completion_date = ? AND status = ?`,
            )
            .bind(
                restoredTotal,
                restoredCompletedInstallments,
                restoredPartialCredit,
                restoredOutstanding,
                restoredLoanStatus,
                actorId,
                now,
                restoredPassDays,
                restoredCompletionDate,
                organizationId,
                loan.id,
                loan.totalAmountPaidMinor,
                loan.actualOutstandingBalanceMinor,
                loan.passDays,
                loan.expectedCompletionDate,
                loan.status,
            ),
        database
            .prepare(
                `UPDATE payment SET status = 'REVERSED', reversed_by_user_id = ?, reversed_at = ?, reversal_reason = ? WHERE organization_id = ? AND id = ? AND status = 'POSTED' AND changes() = 1`,
            )
            .bind(actorId, now, reason, organizationId, record.id),
        database
            .prepare(
                `INSERT INTO cash_transaction (public_id, organization_id, transaction_number, transaction_type, direction, borrower_id, loan_id, payment_id, amount_minor, transaction_at, idempotency_key, notes, created_by_user_id, created_at)
             SELECT ?, ?, ?, 'PAYMENT_REVERSAL', 'CASH_OUT', ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE changes() = 1`,
            )
            .bind(
                reversalCashTransactionPublicId,
                organizationId,
                `CASH-REV-${record.paymentNumber}`,
                record.borrowerId,
                record.loanId,
                record.id,
                record.amountReceivedMinor,
                now,
                `REV-${record.publicId}`,
                reason,
                actorId,
                now,
            ),
        auditTrailAfterChangeStatement(ctx, auditData, database),
        ...allocations.flatMap((allocation) => [
            database
                .prepare(
                    `UPDATE loan_installment SET amount_paid_minor = ?, status = ?, paid_at = ? WHERE organization_id = ? AND id = ?
                     AND EXISTS (SELECT 1 FROM cash_transaction WHERE organization_id = ? AND public_id = ?)`,
                )
                .bind(
                    allocation.amountPaidBeforeMinor,
                    allocation.statusBefore,
                    allocation.paidAtBefore?.getTime() ?? null,
                    organizationId,
                    allocation.loanInstallmentId,
                    organizationId,
                    reversalCashTransactionPublicId,
                ),
            database
                .prepare(
                    `UPDATE payment_allocation SET reversed_by_user_id = ?, reversed_at = ? WHERE organization_id = ? AND payment_id = ? AND loan_installment_id = ?
                     AND EXISTS (SELECT 1 FROM cash_transaction WHERE organization_id = ? AND public_id = ?)`,
                )
                .bind(
                    actorId,
                    now,
                    organizationId,
                    record.id,
                    allocation.loanInstallmentId,
                    organizationId,
                    reversalCashTransactionPublicId,
                ),
        ]),
        ...borrowerTagRecalculationStatements({
            actorId,
            borrowerId: loan.borrowerId,
            calculatedTag,
            database,
            enabled: settings.borrowerTagPolicy.automaticTaggingEnabled,
            historyPublicId: uuidv7(),
            now,
            organizationId,
            guardCashTransactionPublicId: reversalCashTransactionPublicId,
        }),
        ...(principalReversalMinor > 0
            ? [
                  database
                      .prepare(
                          `INSERT INTO capital_transaction (public_id, organization_id, company_fund_id, transaction_number, transaction_type, direction, amount_minor, loan_id, payment_id, cash_transaction_id, transaction_at, created_by_user_id)
                           SELECT ?, ?, fund.id, ?, 'PRINCIPAL_COLLECTION', 'OUT', ?, loan.id, payment.id, cash.id, ?, ?
                             FROM company_fund AS fund
                             INNER JOIN payment ON payment.organization_id = fund.organization_id
                             INNER JOIN loan ON loan.organization_id = payment.organization_id AND loan.id = payment.loan_id
                             INNER JOIN cash_transaction AS cash ON cash.organization_id = payment.organization_id AND cash.public_id = ?
                            WHERE fund.organization_id = ? AND fund.is_primary = TRUE AND payment.id = ?`,
                      )
                      .bind(
                          uuidv7(),
                          organizationId,
                          `CAP-REV-PRI-${record.paymentNumber}`,
                          principalReversalMinor,
                          now,
                          actorId,
                          reversalCashTransactionPublicId,
                          organizationId,
                          record.id,
                      ),
              ]
            : []),
        ...(interestReversalMinor > 0
            ? [
                  database
                      .prepare(
                          `INSERT INTO capital_transaction (public_id, organization_id, company_fund_id, transaction_number, transaction_type, direction, amount_minor, loan_id, payment_id, cash_transaction_id, transaction_at, created_by_user_id)
                           SELECT ?, ?, fund.id, ?, 'INTEREST_COLLECTION', 'OUT', ?, loan.id, payment.id, cash.id, ?, ?
                             FROM company_fund AS fund
                             INNER JOIN payment ON payment.organization_id = fund.organization_id
                             INNER JOIN loan ON loan.organization_id = payment.organization_id AND loan.id = payment.loan_id
                             INNER JOIN cash_transaction AS cash ON cash.organization_id = payment.organization_id AND cash.public_id = ?
                            WHERE fund.organization_id = ? AND fund.is_primary = TRUE AND payment.id = ?`,
                      )
                      .bind(
                          uuidv7(),
                          organizationId,
                          `CAP-REV-INT-${record.paymentNumber}`,
                          interestReversalMinor,
                          now,
                          actorId,
                          reversalCashTransactionPublicId,
                          organizationId,
                          record.id,
                      ),
              ]
            : []),
    ])
    if (results[1].meta.changes !== 1)
        throw new AppError(paymentReverseConflict)
    markAuditTrailRecorded(ctx)
}

export default paymentsRoute
export type PaymentRouteType = ApplyGlobalResponse<
    typeof paymentsRoute,
    import('../../types.js').TGlobalApiResponses
>
