import { dbClient, dbSchema } from '@loanms/database/d1'
import type {
    TApiResponseError,
    TApiResponseOk,
    TApiResponsePaginatedOk,
} from '@loanms/types/shared'
import { env } from 'cloudflare:workers'
import { and, asc, eq, inArray } from 'drizzle-orm'
import { v7 as uuidv7 } from 'uuid'
import { beforeAll, describe, expect, it } from 'vitest'

import { currentManilaDate } from '../../src/services/borrowerPaymentTag.js'
import type {
    TPaymentReceipt,
    TPaymentRecord,
} from '../../src/services/paymentReceipt.js'
import {
    getTestingRequest,
    postTestingRequest,
    queryTestingRequest,
    seedTestingCookies,
    TEST_MEMBER_USER_ID,
    TEST_PRIMARY_ORGANIZATION_ID,
} from '../utilities.js'
import { seedLegacyPayment } from './legacyPayment.fixture.js'
import {
    traceGetRequest,
    traceQueryRequest,
} from './queryPerformance.shared.js'

let memberCookie: string
let ownerCookie: string
let borrowerPublicId: string
let loanPublicId: string
let paymentPublicId: string
let productPublicId: string

const tagPolicy = {
    allowManualOverride: true,
    automaticTaggingEnabled: true,
    blockNewLoanForScammer: false,
    daily: {
        badPayerMaximumMissedInstallments: 1,
        goodPayerMaximumMissedInstallments: 0,
        scammerMinimumMissedInstallments: 2,
    },
    monthly: {
        badPayerMaximumMissedInstallments: 6,
        goodPayerMaximumMissedInstallments: 2,
        scammerMinimumMissedInstallments: 7,
    },
    requireBadPayerRenewalApproval: true,
    requireOverrideReason: true,
    requireScammerRenewalApproval: true,
    showHistoricalWorstTag: true,
    weekly: {
        badPayerMaximumMissedInstallments: 6,
        goodPayerMaximumMissedInstallments: 2,
        scammerMinimumMissedInstallments: 7,
    },
}

const updateSettings = async (
    expectedVersion: number,
    overrides: Partial<{
        allowAdvancePayments: boolean
        allowPartialPayments: boolean
        defaultPaymentFrequency: 'DAILY' | 'MONTHLY' | 'WEEKLY'
        enabledPaymentFrequencies: ('DAILY' | 'MONTHLY' | 'WEEKLY')[]
    }> = {},
) =>
    postTestingRequest('/api/settings/update', {
        body: {
            allowAdvancePayments: true,
            allowPartialPayments: true,
            borrowerTagPolicy: tagPolicy,
            defaultLoanProductPublicId: null,
            defaultPaymentFrequency: 'DAILY',
            enabledPaymentFrequencies: [
                'DAILY',
                'WEEKLY',
                'MONTHLY',
            ],
            expectedVersion,
            idempotencyKey: uuidv7(),
            requireRenewalApproval: true,
            ...overrides,
        },
        cookie: ownerCookie,
    })

beforeAll(async () => {
    ;[
        ownerCookie,
        memberCookie,
    ] = await seedTestingCookies()
    await postTestingRequest('/api/companyFund/setup', {
        body: {
            fundName: '__TEST Payment Primary Fund',
            idempotencyKey: uuidv7(),
            openingCapitalMinor: 100_000_00,
            transactionDate: '2026-10-01',
        },
        cookie: ownerCookie,
    })
    const db = dbClient(env.LOANMSBOFC_D1)
    const formulaPublicId = uuidv7()
    await db.insert(dbSchema.loanFormulaProfile).values({
        allowRenewalPrincipalChange: false,
        effectiveAt: new Date(0),
        finalInstallmentResiduePolicy: 'LAST_INSTALLMENT_ABSORBS_RESIDUE',
        fixedInterestAmountMinor: null,
        installmentCount: 2,
        interestMethod: 'FLAT_PERCENTAGE',
        interestRateBasisPoints: 2_000,
        isActive: true,
        isDefault: true,
        minCompletedInstallments: 0,
        name: '__TEST-Payment Formula',
        organizationId: TEST_PRIMARY_ORGANIZATION_ID,
        partialCreditPolicy: 'CARRY_FORWARD',
        paymentFrequency: 'DAILY',
        publicId: formulaPublicId,
        renewalSettlementMethod: 'COMPLETED_INSTALLMENT_BALANCE',
        roundingMode: 'HALF_UP',
        termDays: 2,
        timezone: 'Asia/Manila',
        version: 1,
    })
    const borrowerResponse = await postTestingRequest('/api/borrowers/create', {
        body: {
            addressLine: '1 __TEST-Payment Street',
            barangay: '__TEST Barangay',
            birthDate: '1990-01-01',
            cityMunicipality: '__TEST City',
            contactNumber: '+639179998811',
            emergencyContactName: '__TEST Emergency',
            emergencyContactNumber: '+639179998812',
            emergencyContactRelationship: 'SIBLING',
            firstName: '__TEST PAYMENT',
            gender: 'PREFER_NOT_TO_SAY',
            idempotencyKey: uuidv7(),
            lastName: 'BORROWER',
            province: '__TEST Province',
        },
        cookie: ownerCookie,
    })
    const borrowerJson =
        await borrowerResponse.json<
            TApiResponseOk<{ borrower: { publicId: string } }>
        >()
    borrowerPublicId = borrowerJson.data.borrower.publicId
    const product = await postTestingRequest('/api/loans/product/create', {
        body: {
            formulaProfilePublicId: formulaPublicId,
            idempotencyKey: uuidv7(),
            maximumPrincipalMinor: 10_000_00,
            minimumPrincipalMinor: 1_000_00,
            name: '__TEST-Payment Product',
        },
        cookie: ownerCookie,
    })
    const productJson =
        await product.json<TApiResponseOk<{ publicId: string }>>()
    productPublicId = productJson.data.publicId
    const create = await postTestingRequest('/api/loans/create', {
        body: {
            borrowerPublicId,
            firstPaymentDate: '2026-10-02',
            idempotencyKey: uuidv7(),
            loanProductPublicId: productPublicId,
            principalMinor: 1_000_00,
            releaseDate: '2026-10-01',
        },
        cookie: ownerCookie,
    })
    const createJson = await create.json<TApiResponseOk<{ publicId: string }>>()
    loanPublicId = createJson.data.publicId
    await postTestingRequest(`/api/loans/${loanPublicId}/approve`, {
        body: {},
        cookie: ownerCookie,
    })
    await postTestingRequest(`/api/loans/${loanPublicId}/release`, {
        body: {},
        cookie: ownerCookie,
    })
    await setTestLoanSchedule(loanPublicId, '2026-10-02')
})

// Release intentionally anchors dates to the current day. Payment scenarios
// own fixed schedules so their overdue, advance-payment, and coverage cases
// exercise the intended dates independently of the day the suite runs.
async function setTestLoanSchedule(publicId: string, firstDueDate: string) {
    const db = dbClient(env.LOANMSBOFC_D1)
    const [record] = await db
        .select({ id: dbSchema.loan.id })
        .from(dbSchema.loan)
        .where(
            and(
                eq(dbSchema.loan.organizationId, TEST_PRIMARY_ORGANIZATION_ID),
                eq(dbSchema.loan.publicId, publicId),
            ),
        )
    const installments = await db
        .select({ id: dbSchema.loanInstallment.id })
        .from(dbSchema.loanInstallment)
        .where(
            and(
                eq(
                    dbSchema.loanInstallment.organizationId,
                    TEST_PRIMARY_ORGANIZATION_ID,
                ),
                eq(dbSchema.loanInstallment.loanId, record!.id),
            ),
        )
        .orderBy(asc(dbSchema.loanInstallment.installmentNumber))
    const dates = installments.map((_, index) => {
        const date = new Date(`${firstDueDate}T00:00:00.000Z`)
        date.setUTCDate(date.getUTCDate() + index)
        return date.toISOString().slice(0, 10)
    })
    for (const [
        index,
        installment,
    ] of installments.entries()) {
        await db
            .update(dbSchema.loanInstallment)
            .set({
                dueDate: dates[index]!,
                periodStart: dates[index]!,
                periodEnd: dates[index]!,
            })
            .where(
                and(
                    eq(
                        dbSchema.loanInstallment.organizationId,
                        TEST_PRIMARY_ORGANIZATION_ID,
                    ),
                    eq(dbSchema.loanInstallment.id, installment.id),
                ),
            )
    }
    const releaseDate = new Date(`${firstDueDate}T00:00:00.000Z`)
    releaseDate.setUTCDate(releaseDate.getUTCDate() - 1)
    await db
        .update(dbSchema.loan)
        .set({
            releaseDate: releaseDate.toISOString().slice(0, 10),
            releasedAt: releaseDate,
            firstPaymentDate: firstDueDate,
            expectedCompletionDate: dates.at(-1)!,
        })
        .where(
            and(
                eq(dbSchema.loan.organizationId, TEST_PRIMARY_ORGANIZATION_ID),
                eq(dbSchema.loan.id, record!.id),
            ),
        )
}

async function createActiveLoan(
    principalMinor = 4_000_00,
    loanProductPublicId = productPublicId,
) {
    const create = await postTestingRequest('/api/loans/create', {
        body: {
            borrowerPublicId,
            firstPaymentDate: '2026-10-10',
            idempotencyKey: uuidv7(),
            loanProductPublicId,
            principalMinor,
            releaseDate: '2026-10-09',
        },
        cookie: ownerCookie,
    })
    const createJson = await create.json<TApiResponseOk<{ publicId: string }>>()
    await postTestingRequest(`/api/loans/${createJson.data.publicId}/approve`, {
        body: {},
        cookie: ownerCookie,
    })
    await postTestingRequest(`/api/loans/${createJson.data.publicId}/release`, {
        body: {},
        cookie: ownerCookie,
    })
    await setTestLoanSchedule(createJson.data.publicId, '2026-10-10')
    return createJson.data.publicId
}

function addTestCalendarDays(date: string, days: number) {
    const result = new Date(`${date}T00:00:00.000Z`)
    result.setUTCDate(result.getUTCDate() + days)
    return result.toISOString().slice(0, 10)
}

describe('Payment and collection API', () => {
    it.each([
        0,
        24_000,
    ])(
        'keeps partial credit at %i paid and uses PASS only for skipped zero-payment dates',
        async (initialPaid) => {
            const publicId = await createActiveLoan(100_000)
            async function readStatuses() {
                const response = await getTestingRequest(
                    `/api/loans/read/${publicId}`,
                    { cookie: ownerCookie },
                )
                expect(response.status).toBe(200)
                return (
                    await response.json<
                        TApiResponseOk<{ installments: { status: string }[] }>
                    >()
                ).data.installments.map((item) => item.status)
            }
            expect(await readStatuses()).toEqual([
                'OVERDUE',
                'OVERDUE',
            ])
            if (initialPaid > 0) {
                // Preserve historical partial credit; new partial payments are forbidden.
                const db = dbClient(env.LOANMSBOFC_D1)
                const [loan] = await db
                    .select({ id: dbSchema.loan.id })
                    .from(dbSchema.loan)
                    .where(eq(dbSchema.loan.publicId, publicId))
                await db
                    .update(dbSchema.loanInstallment)
                    .set({
                        amountPaidMinor: initialPaid,
                        status: 'PARTIAL',
                        paidAt: new Date(),
                    })
                    .where(
                        and(
                            eq(dbSchema.loanInstallment.loanId, loan!.id),
                            eq(dbSchema.loanInstallment.dueDate, '2026-10-10'),
                        ),
                    )
                await db
                    .update(dbSchema.loan)
                    .set({
                        totalAmountPaidMinor: initialPaid,
                        partialPaymentCreditMinor: initialPaid,
                        actualOutstandingBalanceMinor: 120_000 - initialPaid,
                    })
                    .where(eq(dbSchema.loan.id, loan!.id))
                expect(await readStatuses()).toEqual([
                    'PARTIAL',
                    'OVERDUE',
                ])
            }
            const paid = await postTestingRequest('/api/payments/create', {
                cookie: ownerCookie,
                body: {
                    amountReceivedMinor: 60_000,
                    coveredDates: ['2026-10-11'],
                    loanPublicId: publicId,
                    idempotencyKey: uuidv7(),
                    paymentDate: '2026-10-12',
                    paymentMethod: 'CASH',
                },
            })
            expect(paid.status).toBe(201)
            const payment =
                await paid.json<TApiResponseOk<{ publicId: string }>>()
            expect(await readStatuses()).toEqual([
                initialPaid > 0 ? 'PARTIAL' : 'PASS',
                'PAID',
            ])
            const collections = await getTestingRequest(
                `/api/collections/borrower/${borrowerPublicId}`,
                { cookie: ownerCookie },
            )
            const rows = await collections.json<
                TApiResponseOk<
                    {
                        loanPublicId: string
                        dueDate: string
                        status: string
                        amountPaidMinor: number
                    }[]
                >
            >()
            expect(
                rows.data.find(
                    (row) =>
                        row.loanPublicId === publicId &&
                        row.dueDate === '2026-10-10',
                )?.status,
            ).toBe(initialPaid > 0 ? 'PARTIAL' : 'PASS')
            expect(
                rows.data.find(
                    (row) =>
                        row.loanPublicId === publicId &&
                        row.dueDate === '2026-10-10',
                )?.amountPaidMinor,
            ).toBe(initialPaid)
            const overdue = await queryTestingRequest(
                '/api/overdue/readMany',
                { filters: { borrowerPublicId }, limit: 100 },
                { cookie: ownerCookie },
            )
            const overdueRows =
                await overdue.json<
                    TApiResponsePaginatedOk<{ loanPublicId: string }[]>
                >()
            expect(
                overdueRows.data.some((row) => row.loanPublicId === publicId),
            ).toBe(initialPaid > 0)
            expect(
                (
                    await postTestingRequest(
                        `/api/payments/${payment.data.publicId}/reverse`,
                        {
                            cookie: ownerCookie,
                            body: { reason: '__TEST later payment reversal' },
                        },
                    )
                ).status,
            ).toBe(200)
            expect(await readStatuses()).toEqual([
                initialPaid > 0 ? 'PARTIAL' : 'OVERDUE',
                'OVERDUE',
            ])
            const backfill = await postTestingRequest('/api/payments/create', {
                cookie: ownerCookie,
                body: {
                    amountReceivedMinor: 60_000 - initialPaid,
                    coveredDates: ['2026-10-10'],
                    loanPublicId: publicId,
                    idempotencyKey: uuidv7(),
                    paymentDate: '2026-10-12',
                    paymentMethod: 'CASH',
                },
            })
            expect(backfill.status).toBe(201)
            expect(await readStatuses()).toEqual([
                'PAID',
                'OVERDUE',
            ])
        },
    )

    it('preserves all original dates when PASS dates are recorded, settled, and reversed', async () => {
        const publicId = await createActiveLoan(100_000)
        const db = dbClient(env.LOANMSBOFC_D1)
        const [loan] = await db
            .select({ id: dbSchema.loan.id })
            .from(dbSchema.loan)
            .where(eq(dbSchema.loan.publicId, publicId))
        const [source] = await db
            .select()
            .from(dbSchema.loanInstallment)
            .where(eq(dbSchema.loanInstallment.loanId, loan!.id))
        await db
            .update(dbSchema.loanInstallment)
            .set({ amountDueMinor: 30_000 })
            .where(eq(dbSchema.loanInstallment.loanId, loan!.id))
        const { id: _id, ...base } = source!
        for (const number of [
            3,
            4,
        ]) {
            const date = `2026-10-${number + 9}`
            await db.insert(dbSchema.loanInstallment).values({
                ...base,
                publicId: uuidv7(),
                installmentNumber: number,
                amountDueMinor: 30_000,
                periodStart: date,
                periodEnd: date,
                dueDate: date,
            })
        }
        await db
            .update(dbSchema.loan)
            .set({
                installmentCount: 4,
                termDays: 4,
                installmentAmountMinor: 30_000,
                dailyPaymentAmountMinor: 30_000,
                expectedCompletionDate: '2026-10-13',
            })
            .where(eq(dbSchema.loan.id, loan!.id))
        const response = await postTestingRequest('/api/payments/create', {
            cookie: ownerCookie,
            body: {
                amountReceivedMinor: 30_000,
                coveredDates: ['2026-10-12'],
                idempotencyKey: uuidv7(),
                loanPublicId: publicId,
                paymentDate: '2026-10-12',
                paymentMethod: 'CASH',
            },
        })
        expect(response.status).toBe(201)
        const [adjusted] = await db
            .select({
                passDays: dbSchema.loan.passedDays,
                expectedCompletionDate: dbSchema.loan.expectedCompletionDate,
            })
            .from(dbSchema.loan)
            .where(eq(dbSchema.loan.id, loan!.id))
        expect(adjusted).toEqual({
            passDays: 2,
            expectedCompletionDate: '2026-10-13',
        })
        const rows = await db
            .select({
                date: dbSchema.loanInstallment.dueDate,
                paid: dbSchema.loanInstallment.amountPaidMinor,
            })
            .from(dbSchema.loanInstallment)
            .where(eq(dbSchema.loanInstallment.loanId, loan!.id))
            .orderBy(asc(dbSchema.loanInstallment.installmentNumber))
        expect(rows).toEqual([
            { date: '2026-10-10', paid: 0 },
            { date: '2026-10-11', paid: 0 },
            { date: '2026-10-12', paid: 30_000 },
            { date: '2026-10-13', paid: 0 },
        ])
        async function expectTerm(passDays: number) {
            const [record] = await db
                .select({
                    passDays: dbSchema.loan.passedDays,
                    date: dbSchema.loan.expectedCompletionDate,
                })
                .from(dbSchema.loan)
                .where(eq(dbSchema.loan.id, loan!.id))
            expect(record).toEqual({ passDays, date: '2026-10-13' })
            const schedule = await db
                .select({
                    date: dbSchema.loanInstallment.dueDate,
                    periodStart: dbSchema.loanInstallment.periodStart,
                    periodEnd: dbSchema.loanInstallment.periodEnd,
                })
                .from(dbSchema.loanInstallment)
                .where(eq(dbSchema.loanInstallment.loanId, loan!.id))
                .orderBy(asc(dbSchema.loanInstallment.installmentNumber))
            expect(schedule).toEqual(
                [
                    '2026-10-10',
                    '2026-10-11',
                    '2026-10-12',
                    '2026-10-13',
                ].map((date) => ({ date, periodStart: date, periodEnd: date })),
            )
        }
        const draft = {
            loanPublicId: publicId,
            coveredDates: ['2026-10-10'],
            amountReceivedMinor: 30_000,
            paymentDate: '2026-10-12',
            paymentMethod: 'CASH',
        }
        expect(
            (
                await postTestingRequest('/api/payments/create', {
                    cookie: ownerCookie,
                    body: {
                        ...draft,
                        amountReceivedMinor: 15_000,
                        idempotencyKey: uuidv7(),
                    },
                })
            ).status,
        ).toBe(409)
        await expectTerm(2)
        const input = { ...draft, idempotencyKey: uuidv7() }
        const preview = await postTestingRequest('/api/payments/quote', {
            cookie: ownerCookie,
            body: draft,
        })
        expect(
            (
                await preview.json<
                    TApiResponseOk<{
                        recoveredPassDays: number
                        termDayAdjustment: number
                    }>
                >()
            ).data,
        ).toMatchObject({ recoveredPassDays: 1, termDayAdjustment: 0 })
        const first = await postTestingRequest('/api/payments/create', {
            cookie: ownerCookie,
            body: input,
        })
        expect(first.status).toBe(201)
        const firstPayment =
            await first.json<TApiResponseOk<{ publicId: string }>>()
        await expectTerm(1)
        expect(
            (
                await postTestingRequest('/api/payments/create', {
                    cookie: ownerCookie,
                    body: input,
                })
            ).status,
        ).toBe(200)
        await expectTerm(1)
        const second = await postTestingRequest('/api/payments/create', {
            cookie: ownerCookie,
            body: {
                ...draft,
                amountReceivedMinor: 30_000,
                coveredDates: ['2026-10-11'],
                idempotencyKey: uuidv7(),
            },
        })
        expect(second.status).toBe(201)
        const secondPayment =
            await second.json<TApiResponseOk<{ publicId: string }>>()
        await expectTerm(0)
        for (const id of [
            secondPayment.data.publicId,
            firstPayment.data.publicId,
        ]) {
            expect(
                (
                    await postTestingRequest(`/api/payments/${id}/reverse`, {
                        cookie: ownerCookie,
                        body: { reason: '__TEST PASS settlement reversal' },
                    })
                ).status,
            ).toBe(200)
        }
        await expectTerm(2)
    })

    it('records skipped past dates as PASS from Record Payment and still accepts overdue backfill', async () => {
        const publicId = await createActiveLoan(100_000)
        const draft = {
            amountReceivedMinor: 60_000,
            coveredDates: ['2026-10-11'],
            loanPublicId: publicId,
            paymentDate: '2026-10-12',
            paymentMethod: 'CASH',
        }
        const db = dbClient(env.LOANMSBOFC_D1)
        const [loan] = await db
            .select({ id: dbSchema.loan.id })
            .from(dbSchema.loan)
            .where(eq(dbSchema.loan.publicId, publicId))
        const preview = await postTestingRequest('/api/payments/quote', {
            body: draft,
            cookie: ownerCookie,
        })
        expect(preview.status).toBe(200)
        const quoted = await preview.json<
            TApiResponseOk<{
                passDates: string[]
                additionalPassDays: number
                expectedCompletionDate: string
                allocations: { dueDate: string }[]
            }>
        >()
        expect(quoted.data).toMatchObject({
            passDates: ['2026-10-10'],
            additionalPassDays: 1,
            expectedCompletionDate: '2026-10-11',
        })
        expect(quoted.data.allocations.map((entry) => entry.dueDate)).toEqual([
            '2026-10-11',
        ])
        expect(
            await db
                .select()
                .from(dbSchema.loanCollectionPass)
                .where(eq(dbSchema.loanCollectionPass.loanId, loan!.id)),
        ).toHaveLength(0)
        const input = { ...draft, idempotencyKey: uuidv7() }
        expect(
            (
                await postTestingRequest('/api/payments/create', {
                    body: input,
                    cookie: ownerCookie,
                })
            ).status,
        ).toBe(201)
        expect(
            (
                await postTestingRequest('/api/payments/create', {
                    body: input,
                    cookie: ownerCookie,
                })
            ).status,
        ).toBe(200)
        expect(
            (
                await postTestingRequest('/api/payments/create', {
                    body: { ...draft, idempotencyKey: uuidv7() },
                    cookie: ownerCookie,
                })
            ).status,
        ).toBe(409)
        const [adjusted] = await db
            .select({
                passDays: dbSchema.loan.passedDays,
                expectedCompletionDate: dbSchema.loan.expectedCompletionDate,
            })
            .from(dbSchema.loan)
            .where(eq(dbSchema.loan.id, loan!.id))
        expect(adjusted).toEqual({
            passDays: 1,
            expectedCompletionDate: '2026-10-11',
        })
        expect(
            await db
                .select()
                .from(dbSchema.loanCollectionPass)
                .where(eq(dbSchema.loanCollectionPass.loanId, loan!.id)),
        ).toHaveLength(1)
        const installments = await db
            .select({
                paid: dbSchema.loanInstallment.amountPaidMinor,
                dueDate: dbSchema.loanInstallment.dueDate,
            })
            .from(dbSchema.loanInstallment)
            .where(eq(dbSchema.loanInstallment.loanId, loan!.id))
            .orderBy(asc(dbSchema.loanInstallment.installmentNumber))
        expect(installments).toEqual([
            { paid: 0, dueDate: '2026-10-10' },
            { paid: 60_000, dueDate: '2026-10-11' },
        ])
        const backfill = await postTestingRequest('/api/payments/create', {
            body: {
                ...draft,
                amountReceivedMinor: 60_000,
                coveredDates: ['2026-10-10'],
                idempotencyKey: uuidv7(),
            },
            cookie: ownerCookie,
        })
        expect(backfill.status).toBe(201)
        const paid = await backfill.json<
            TApiResponseOk<{
                publicId: string
                actualOutstandingBalanceAfterPaymentMinor: number
            }>
        >()
        expect(paid.data.actualOutstandingBalanceAfterPaymentMinor).toBe(0)
        expect(
            (
                await postTestingRequest(
                    `/api/payments/${paid.data.publicId}/reverse`,
                    {
                        body: { reason: '__TEST overdue backfill correction' },
                        cookie: ownerCookie,
                    },
                )
            ).status,
        ).toBe(200)
        const [restored] = await db
            .select({
                passDays: dbSchema.loan.passedDays,
                outstanding: dbSchema.loan.actualOutstandingBalanceMinor,
            })
            .from(dbSchema.loan)
            .where(eq(dbSchema.loan.id, loan!.id))
        expect(restored).toEqual({ passDays: 1, outstanding: 60_000 })
    })

    it('passes a daily installment without removing earlier overdue collections', async () => {
        const publicId = await createActiveLoan(100_000)
        const firstDueDate = addTestCalendarDays(currentManilaDate(), 1)
        await setTestLoanSchedule(publicId, firstDueDate)
        const passedInstallmentDueDate = addTestCalendarDays(firstDueDate, 1)
        const db = dbClient(env.LOANMSBOFC_D1)
        const [loan] = await db
            .select({
                expectedCompletionDate: dbSchema.loan.expectedCompletionDate,
                id: dbSchema.loan.id,
                passDays: dbSchema.loan.passedDays,
            })
            .from(dbSchema.loan)
            .where(eq(dbSchema.loan.publicId, publicId))
        const installments = await db
            .select({
                dueDate: dbSchema.loanInstallment.dueDate,
                id: dbSchema.loanInstallment.id,
                publicId: dbSchema.loanInstallment.publicId,
                status: dbSchema.loanInstallment.status,
            })
            .from(dbSchema.loanInstallment)
            .where(eq(dbSchema.loanInstallment.loanId, loan!.id))
            .orderBy(asc(dbSchema.loanInstallment.installmentNumber))
        await db
            .update(dbSchema.loanInstallment)
            .set({ status: 'OVERDUE' })
            .where(eq(dbSchema.loanInstallment.id, installments[0]!.id))

        const input = {
            idempotencyKey: uuidv7(),
            loanInstallmentPublicId: installments[1]!.publicId,
            loanPublicId: publicId,
        }
        const passed = await postTestingRequest('/api/payments/pass', {
            body: input,
            cookie: ownerCookie,
        })
        expect(passed.status).toBe(200)
        expect(passed.headers.get('audit-event-recorded')).toBe('true')
        expect(
            (
                await passed.json<
                    TApiResponseOk<{
                        expectedCompletionDate: string
                        passDays: number
                    }>
                >()
            ).data,
        ).toEqual({
            expectedCompletionDate: passedInstallmentDueDate,
            passDays: 1,
            loanPublicId: publicId,
        })
        const replay = await postTestingRequest('/api/payments/pass', {
            body: input,
            cookie: ownerCookie,
        })
        expect(replay.status).toBe(200)
        expect(replay.headers.get('audit-event-recorded')).toBeNull()
        const secondPass = await postTestingRequest('/api/payments/pass', {
            body: {
                ...input,
                idempotencyKey: uuidv7(),
            },
            cookie: ownerCookie,
        })
        expect(secondPass.status).toBe(409)

        const schedule = await db
            .select({
                dueDate: dbSchema.loanInstallment.dueDate,
                status: dbSchema.loanInstallment.status,
            })
            .from(dbSchema.loanInstallment)
            .where(eq(dbSchema.loanInstallment.loanId, loan!.id))
            .orderBy(asc(dbSchema.loanInstallment.installmentNumber))
        expect(schedule).toEqual([
            { dueDate: firstDueDate, status: 'OVERDUE' },
            { dueDate: passedInstallmentDueDate, status: 'UPCOMING' },
        ])
        const detail = await getTestingRequest(`/api/loans/read/${publicId}`, {
            cookie: ownerCookie,
        })
        expect(detail.status).toBe(200)
        const detailJson = await detail.json<
            TApiResponseOk<{
                installments: { dueDate: string; status: string }[]
            }>
        >()
        expect(detailJson.data.installments[1]).toMatchObject({
            dueDate: passedInstallmentDueDate,
            status: 'PASS',
        })
        for (const path of [
            `/api/collections/date/${passedInstallmentDueDate}`,
            `/api/collections/borrower/${borrowerPublicId}`,
        ]) {
            const response = await getTestingRequest(path, {
                cookie: ownerCookie,
            })
            expect(response.status).toBe(200)
            const json = await response.json<
                TApiResponseOk<
                    {
                        loanPublicId: string
                        dueDate: string
                        status: string
                        remainingAmountMinor: number
                    }[]
                >
            >()
            expect(json.data).toContainEqual(
                expect.objectContaining({
                    loanPublicId: publicId,
                    dueDate: passedInstallmentDueDate,
                    status: 'PASS',
                    remainingAmountMinor: 60_000,
                }),
            )
        }
        expect(
            await db
                .select({ id: dbSchema.loanCollectionPass.id })
                .from(dbSchema.loanCollectionPass)
                .where(eq(dbSchema.loanCollectionPass.loanId, loan!.id)),
        ).toHaveLength(1)

        const collection = await postTestingRequest('/api/payments/create', {
            body: {
                amountReceivedMinor: 120_000,
                idempotencyKey: uuidv7(),
                loanPublicId: publicId,
                paymentDate: passedInstallmentDueDate,
                paymentMethod: 'CASH',
            },
            cookie: ownerCookie,
        })
        expect(collection.status).toBe(201)
        expect(
            (
                await collection.json<
                    TApiResponseOk<{
                        allocations: { dueDate: string }[]
                    }>
                >()
            ).data.allocations.map((allocation) => allocation.dueDate),
        ).toEqual([
            firstDueDate,
            passedInstallmentDueDate,
        ])
    })

    it.each([
        { mode: 'automatic', coveredDates: undefined },
        { mode: 'single-date', coveredDates: ['2026-10-11'] },
        {
            mode: 'multiple-date',
            coveredDates: [
                '2026-10-10',
                '2026-10-11',
            ],
        },
    ])(
        'rejects partial credit in $mode mode without financial effects',
        async ({ coveredDates }) => {
            const publicId = await createActiveLoan(100_000)
            const draft = {
                amountReceivedMinor: 37_500,
                ...(coveredDates === undefined ? {} : { coveredDates }),
                loanPublicId: publicId,
                paymentDate: '2026-10-11',
                paymentMethod: 'CASH',
            }
            for (const action of [
                'quote',
                'create',
            ]) {
                const response = await postTestingRequest(
                    `/api/payments/${action}`,
                    {
                        cookie: ownerCookie,
                        body: {
                            ...draft,
                            ...(action === 'create'
                                ? { idempotencyKey: uuidv7() }
                                : {}),
                        },
                    },
                )
                expect(response.status).toBe(409)
                expect(response.headers.get('audit-event-recorded')).toBeNull()
            }
            const db = dbClient(env.LOANMSBOFC_D1)
            const [loan] = await db
                .select({
                    id: dbSchema.loan.id,
                    paid: dbSchema.loan.totalAmountPaidMinor,
                })
                .from(dbSchema.loan)
                .where(eq(dbSchema.loan.publicId, publicId))
            expect(loan!.paid).toBe(0)
            expect(
                await db
                    .select({ id: dbSchema.payment.id })
                    .from(dbSchema.payment)
                    .where(eq(dbSchema.payment.loanId, loan!.id)),
            ).toHaveLength(0)
            const whole = await postTestingRequest('/api/payments/quote', {
                cookie: ownerCookie,
                body: { ...draft, amountReceivedMinor: 60_000 },
            })
            expect(whole.status).toBe(200)
            const wholeQuote =
                await whole.json<
                    TApiResponseOk<{ additionalPassDays: number }>
                >()
            // Selected dates with no allocation cannot turn intervening dates into PASS.
            expect(wholeQuote.data.additionalPassDays).toBe(
                coveredDates?.length === 1 ? 1 : 0,
            )
        },
    )

    it('quotes, posts idempotently, allocates FIFO, and reverses a payment with ledger evidence', async () => {
        expect((await updateSettings(0)).status).toBe(200)
        const idempotencyKey = uuidv7()
        const body = {
            amountReceivedMinor: 60_000,
            idempotencyKey,
            loanPublicId,
            notes: '__TEST Payment history note',
            paymentDate: '2026-10-03',
            paymentMethod: 'CASH',
            referenceNumber: '__TEST-Receipt',
        }
        const quote = await postTestingRequest('/api/payments/quote', {
            body: {
                amountReceivedMinor: body.amountReceivedMinor,
                loanPublicId,
                paymentDate: body.paymentDate,
                paymentMethod: body.paymentMethod,
                referenceNumber: body.referenceNumber,
            },
            cookie: ownerCookie,
        })
        const posted = await postTestingRequest('/api/payments/create', {
            body,
            cookie: ownerCookie,
        })
        const postedJson =
            await posted.json<TApiResponseOk<{ publicId: string }>>()
        paymentPublicId = postedJson.data.publicId
        const replay = await postTestingRequest('/api/payments/create', {
            body,
            cookie: ownerCookie,
        })
        const collections = await getTestingRequest(
            '/api/collections/overdue',
            {
                cookie: ownerCookie,
            },
        )
        const history = await queryTestingRequest(
            '/api/payments/readMany',
            { filters: { loanPublicId } },
            { cookie: ownerCookie },
        )
        const historyJson =
            await history.json<
                TApiResponsePaginatedOk<
                    { notes: string | null; publicId: string }[]
                >
            >()
        const reverse = await postTestingRequest(
            `/api/payments/${paymentPublicId}/reverse`,
            {
                body: { reason: '__TEST incorrect cash entry' },
                cookie: ownerCookie,
            },
        )
        const tag = await getTestingRequest(
            `/api/borrowers/paymentTag/read/${borrowerPublicId}`,
            { cookie: ownerCookie },
        )
        const tagJson = await tag.json<
            TApiResponseOk<{
                currentCalculatedTag: string
                currentTag: string
                historicalWorstTag: string | null
                missedInstallmentCount: number
            }>
        >()
        const db = dbClient(env.LOANMSBOFC_D1)
        const [payment] = await db
            .select({ status: dbSchema.payment.status })
            .from(dbSchema.payment)
            .where(
                and(
                    eq(
                        dbSchema.payment.organizationId,
                        TEST_PRIMARY_ORGANIZATION_ID,
                    ),
                    eq(dbSchema.payment.publicId, paymentPublicId),
                ),
            )
        const ledgerRows = await db
            .select({ type: dbSchema.cashTransaction.transactionType })
            .from(dbSchema.cashTransaction)
            .where(
                eq(
                    dbSchema.cashTransaction.paymentId,
                    (
                        await db
                            .select({ id: dbSchema.payment.id })
                            .from(dbSchema.payment)
                            .where(
                                eq(dbSchema.payment.publicId, paymentPublicId),
                            )
                            .limit(1)
                    )[0]!.id,
                ),
            )
        const tagHistory = await db
            .select({
                paymentTag: dbSchema.borrowerPaymentTagHistory.paymentTag,
                source: dbSchema.borrowerPaymentTagHistory.paymentTagSource,
                systemPaymentTag:
                    dbSchema.borrowerPaymentTagHistory.systemPaymentTag,
            })
            .from(dbSchema.borrowerPaymentTagHistory)

        expect(quote.status).toBe(200)
        expect(posted.status).toBe(201)
        expect(posted.headers.get('audit-event-recorded')).toBe('true')
        expect(replay.status).toBe(200)
        expect(replay.headers.get('audit-event-recorded')).toBeNull()
        expect(collections.status).toBe(200)
        expect(history.status).toBe(200)
        expect(historyJson.data).toEqual(
            expect.arrayContaining([
                expect.objectContaining({
                    notes: '__TEST Payment history note',
                    publicId: paymentPublicId,
                }),
            ]),
        )
        expect(reverse.status).toBe(200)
        expect(reverse.headers.get('audit-event-recorded')).toBe('true')
        expect(tagJson.data).toMatchObject({
            currentCalculatedTag: 'SCAMMER',
            currentTag: 'SCAMMER',
            historicalWorstTag: 'SCAMMER',
            missedInstallmentCount: 2,
        })
        expect(payment).toEqual({ status: 'REVERSED' })
        expect(ledgerRows.map((row) => row.type)).toEqual([
            'PAYMENT_RECEIVED',
            'PAYMENT_REVERSAL',
        ])
        expect(tagHistory).toEqual([
            {
                paymentTag: 'SCAMMER',
                source: 'SYSTEM',
                systemPaymentTag: 'SCAMMER',
            },
        ])

        const unallocated = await postTestingRequest('/api/payments/create', {
            body: {
                amountReceivedMinor: 1_200_01,
                idempotencyKey: uuidv7(),
                loanPublicId,
                paymentDate: '2026-10-03',
                paymentMethod: 'CASH',
            },
            cookie: ownerCookie,
        })
        const unallocatedJson = await unallocated.json<TApiResponseError>()
        expect(unallocated.status).toBe(409)
        expect(unallocatedJson.error.code).toBe('CONFLICT')

        const overdue = await queryTestingRequest(
            '/api/overdue/readMany',
            { filters: {}, limit: 100, offset: 0, sortOrder: 'desc' },
            { cookie: ownerCookie },
        )
        const overdueJson =
            await overdue.json<
                TApiResponsePaginatedOk<{ loanPublicId: string }[]>
            >()
        expect(overdue.status).toBe(200)
        expect(overdueJson.count).toBeGreaterThanOrEqual(1)
        expect(overdueJson.data).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ loanPublicId }),
            ]),
        )

        const report = await queryTestingRequest(
            '/api/reports/summary',
            { filters: { dateFrom: '2026-10-03', dateTo: '2026-10-03' } },
            { cookie: ownerCookie },
        )
        const reportJson = await report.json<
            TApiResponseOk<{
                currentAsOfDate: string
                currentOutstandingReceivableMinor: number
                periodCashInMinor: number
                periodDateFrom: string | null
                periodDateTo: string | null
            }>
        >()
        expect(report.status).toBe(200)
        expect(reportJson.data).toMatchObject({
            currentAsOfDate: currentManilaDate(),
            periodDateFrom: '2026-10-03',
            periodDateTo: '2026-10-03',
        })
        expect(reportJson.data.periodCashInMinor).toBe(0)
        expect(
            reportJson.data.currentOutstandingReceivableMinor,
        ).toBeGreaterThan(0)
    })

    it('enforces payment settings before recording financial effects', async () => {
        const policyLoanPublicId = await createActiveLoan()
        const db = dbClient(env.LOANMSBOFC_D1)
        const [settings] = await db
            .select({ version: dbSchema.systemSettings.version })
            .from(dbSchema.systemSettings)
            .where(
                and(
                    eq(
                        dbSchema.systemSettings.organizationId,
                        TEST_PRIMARY_ORGANIZATION_ID,
                    ),
                    eq(dbSchema.systemSettings.isCurrent, true),
                ),
            )
        const version = settings?.version ?? 0
        expect(
            (
                await updateSettings(version, {
                    allowAdvancePayments: false,
                    allowPartialPayments: false,
                })
            ).status,
        ).toBe(200)

        const partial = await postTestingRequest('/api/payments/create', {
            body: {
                amountReceivedMinor: 1,
                idempotencyKey: uuidv7(),
                loanPublicId: policyLoanPublicId,
                paymentDate: '2026-10-10',
                paymentMethod: 'CASH',
            },
            cookie: ownerCookie,
        })
        const advance = await postTestingRequest('/api/payments/create', {
            body: {
                amountReceivedMinor: 2_400_00,
                coveredDates: ['2026-10-10'],
                idempotencyKey: uuidv7(),
                loanPublicId: policyLoanPublicId,
                paymentDate: '2026-10-09',
                paymentMethod: 'CASH',
            },
            cookie: ownerCookie,
        })
        expect(partial.status).toBe(409)
        expect(advance.status).toBe(409)

        expect(
            (
                await updateSettings(version + 1, {
                    defaultPaymentFrequency: 'WEEKLY',
                    enabledPaymentFrequencies: ['WEEKLY'],
                })
            ).status,
        ).toBe(200)
        const disabledFrequency = await postTestingRequest(
            '/api/payments/quote',
            {
                body: {
                    amountReceivedMinor: 1_000,
                    loanPublicId: policyLoanPublicId,
                    paymentDate: '2026-10-10',
                    paymentMethod: 'CASH',
                },
                cookie: ownerCookie,
            },
        )
        expect(disabledFrequency.status).toBe(409)
        expect((await updateSettings(version + 2)).status).toBe(200)
    })

    it('accepts whole-installment payments and permits only one concurrent winner', async () => {
        const cumulativeLoanPublicId = await createActiveLoan()
        const cumulativePayments = []
        for (let index = 0; index < 2; index += 1) {
            cumulativePayments.push(
                await postTestingRequest('/api/payments/create', {
                    body: {
                        amountReceivedMinor: 2_400_00,
                        idempotencyKey: uuidv7(),
                        loanPublicId: cumulativeLoanPublicId,
                        paymentDate: '2026-10-10',
                        paymentMethod: 'CASH',
                    },
                    cookie: ownerCookie,
                }),
            )
        }
        expect(cumulativePayments.map((response) => response.status)).toEqual([
            201,
            201,
        ])
        const cumulativeHistory = await queryTestingRequest(
            '/api/payments/readMany',
            { filters: { loanPublicId: cumulativeLoanPublicId } },
            { cookie: ownerCookie },
        )
        const cumulativeJson =
            await cumulativeHistory.json<
                TApiResponsePaginatedOk<{ amountReceivedMinor: number }[]>
            >()
        expect(
            cumulativeJson.data.reduce(
                (total, payment) => total + payment.amountReceivedMinor,
                0,
            ),
        ).toBe(4_800_00)

        const concurrentLoanPublicId = await createActiveLoan()
        const concurrentBody = {
            amountReceivedMinor: 2_400_00,
            idempotencyKey: uuidv7(),
            loanPublicId: concurrentLoanPublicId,
            paymentDate: '2026-10-10',
            paymentMethod: 'CASH',
        }
        const concurrent = await Promise.all([
            postTestingRequest('/api/payments/create', {
                body: concurrentBody,
                cookie: ownerCookie,
            }),
            postTestingRequest('/api/payments/create', {
                body: concurrentBody,
                cookie: ownerCookie,
            }),
        ])
        expect(concurrent.some((response) => response.status === 201)).toBe(
            true,
        )
        expect(
            concurrent.every((response) =>
                [
                    200,
                    201,
                    409,
                ].includes(response.status),
            ),
        ).toBe(true)
        const concurrentHistory = await queryTestingRequest(
            '/api/payments/readMany',
            { filters: { loanPublicId: concurrentLoanPublicId } },
            { cookie: ownerCookie },
        )
        const concurrentJson =
            await concurrentHistory.json<TApiResponsePaginatedOk<unknown[]>>()
        expect(concurrentJson.count).toBe(1)
    })

    it('enforces Cashier, Collector assignment, and Viewer read-only boundaries', async () => {
        const db = dbClient(env.LOANMSBOFC_D1)
        const setRole = async (role: string) =>
            db
                .update(dbSchema.member)
                .set({ role })
                .where(
                    and(
                        eq(
                            dbSchema.member.organizationId,
                            TEST_PRIMARY_ORGANIZATION_ID,
                        ),
                        eq(dbSchema.member.userId, TEST_MEMBER_USER_ID),
                    ),
                )

        await setRole('viewer')
        const viewerPayment = await postTestingRequest('/api/payments/create', {
            body: {
                amountReceivedMinor: 1_000,
                idempotencyKey: uuidv7(),
                loanPublicId,
                paymentDate: '2026-10-03',
                paymentMethod: 'CASH',
            },
            cookie: memberCookie,
        })
        const viewerBorrower = await postTestingRequest(
            '/api/borrowers/create',
            {
                body: {},
                cookie: memberCookie,
            },
        )
        const viewerReport = await queryTestingRequest(
            '/api/reports/summary',
            { filters: {} },
            { cookie: memberCookie },
        )

        await setRole('cashier')
        const cashierQuote = await postTestingRequest('/api/payments/quote', {
            body: {
                amountReceivedMinor: 60_000,
                loanPublicId,
                paymentDate: '2026-10-03',
                paymentMethod: 'CASH',
            },
            cookie: memberCookie,
        })
        const cashierReverse = await postTestingRequest(
            `/api/payments/${paymentPublicId}/reverse`,
            {
                body: { reason: '__TEST cashier cannot reverse' },
                cookie: memberCookie,
            },
        )

        await setRole('collector')
        const collectorUnassigned = await postTestingRequest(
            '/api/payments/quote',
            {
                body: {
                    amountReceivedMinor: 60_000,
                    loanPublicId,
                    paymentDate: '2026-10-03',
                    paymentMethod: 'CASH',
                },
                cookie: memberCookie,
            },
        )
        const [loan] = await db
            .select({ id: dbSchema.loan.id })
            .from(dbSchema.loan)
            .where(eq(dbSchema.loan.publicId, loanPublicId))
        await db.insert(dbSchema.loanCollectionAssignment).values({
            assignedByUserId: TEST_MEMBER_USER_ID,
            collectorUserId: TEST_MEMBER_USER_ID,
            loanId: loan!.id,
            organizationId: TEST_PRIMARY_ORGANIZATION_ID,
        })
        const collectorAssigned = await postTestingRequest(
            '/api/payments/quote',
            {
                body: {
                    amountReceivedMinor: 60_000,
                    loanPublicId,
                    paymentDate: '2026-10-03',
                    paymentMethod: 'CASH',
                },
                cookie: memberCookie,
            },
        )

        expect(viewerPayment.status).toBe(403)
        expect(viewerBorrower.status).toBe(403)
        expect(viewerReport.status).toBe(200)
        expect(cashierQuote.status).toBe(200)
        expect(cashierReverse.status).toBe(403)
        expect(collectorUnassigned.status).toBe(403)
        expect(collectorAssigned.status).toBe(200)

        // Cross the D1 100-bind boundary without changing the assigned loan's
        // installments. The scope must stay a SQL subquery, not an ID array.
        const [source] = await db
            .select()
            .from(dbSchema.loan)
            .where(
                and(
                    eq(
                        dbSchema.loan.organizationId,
                        TEST_PRIMARY_ORGANIZATION_ID,
                    ),
                    eq(dbSchema.loan.publicId, loanPublicId),
                ),
            )
            .limit(1)
        const { id: _id, ...base } = source!
        const inserts = Array.from({ length: 100 }, () => {
            const publicId = uuidv7()
            return db
                .insert(dbSchema.loan)
                .values({
                    ...base,
                    publicId,
                    loanNumber: `__TEST-SCOPE-${publicId}`,
                    createIdempotencyKey: uuidv7(),
                    releaseIdempotencyKey: uuidv7(),
                })
                .returning({ id: dbSchema.loan.id })
        })
        const [
            first,
            ...remaining
        ] = inserts
        const clones = (
            await db.batch([
                first!,
                ...remaining,
            ])
        ).flat()
        const assignments = clones.map((record) =>
            db.insert(dbSchema.loanCollectionAssignment).values({
                assignedByUserId: TEST_MEMBER_USER_ID,
                collectorUserId: TEST_MEMBER_USER_ID,
                loanId: record.id,
                organizationId: TEST_PRIMARY_ORGANIZATION_ID,
            }),
        )
        const [
            firstAssignment,
            ...remainingAssignments
        ] = assignments
        await db.batch([
            firstAssignment!,
            ...remainingAssignments,
        ])
        const collections = await traceGetRequest(
            `/api/collections/borrower/${borrowerPublicId}`,
            memberCookie,
        )
        expect(collections.response.status).toBe(200)
        const schedule =
            await collections.response.json<
                TApiResponseOk<
                    { loanPublicId: string; remainingAmountMinor: number }[]
                >
            >()
        expect(schedule.data).toHaveLength(2)
        expect(
            schedule.data.every(
                (item) =>
                    item.loanPublicId === loanPublicId &&
                    item.remainingAmountMinor > 0,
            ),
        ).toBe(true)
        expect(
            collections.statements.filter((query) =>
                /from "loan_installment"/i.test(query),
            ),
        ).toHaveLength(1)
        expect(
            collections.statements.filter((query) =>
                /from "loan_collection_assignment"/i.test(query),
            ),
        ).toHaveLength(1)
        expect(Math.max(...collections.boundParameters)).toBeLessThanOrEqual(
            100,
        )
    })

    it('generates Cash references and requires entered electronic references', async () => {
        const referenceLoanPublicId = await createActiveLoan(100_000)
        const base = {
            amountReceivedMinor: 60_000,
            loanPublicId: referenceLoanPublicId,
            paymentDate: '2026-10-10',
        }
        for (const paymentMethod of [
            'GCASH',
            'BANK',
        ]) {
            const missingReference = await postTestingRequest(
                '/api/payments/quote',
                {
                    body: { ...base, paymentMethod },
                    cookie: ownerCookie,
                },
            )
            expect(missingReference.status).toBe(400)
        }

        const cash = await postTestingRequest('/api/payments/create', {
            body: {
                ...base,
                idempotencyKey: uuidv7(),
                paymentMethod: 'CASH',
                referenceNumber: '__TEST-ignored-cash-reference',
            },
            cookie: ownerCookie,
        })
        const cashJson = await cash.json<
            TApiResponseOk<{
                paymentNumber: string
                referenceNumber: string
            }>
        >()
        expect(cash.status).toBe(201)
        expect(cashJson.data.referenceNumber).toBe(cashJson.data.paymentNumber)

        const bank = await postTestingRequest('/api/payments/create', {
            body: {
                ...base,
                idempotencyKey: uuidv7(),
                paymentDate: '2026-10-11',
                paymentMethod: 'BANK',
                referenceNumber: '__TEST-BANK-TRANSFER-1',
            },
            cookie: ownerCookie,
        })
        const bankJson =
            await bank.json<TApiResponseOk<{ referenceNumber: string }>>()
        expect(bank.status).toBe(201)
        expect(bankJson.data.referenceNumber).toBe('__TEST-BANK-TRANSFER-1')
    })
    it('records whole installments on selected dates and reverses without losing paid counts', async () => {
        const db = dbClient(env.LOANMSBOFC_D1)
        const [profile] = await db
            .insert(dbSchema.loanFormulaProfile)
            .values({
                allowRenewalPrincipalChange: false,
                effectiveAt: new Date(0),
                finalInstallmentResiduePolicy:
                    'LAST_INSTALLMENT_ABSORBS_RESIDUE',
                fixedInterestAmountMinor: null,
                installmentCount: 7,
                interestMethod: 'FLAT_PERCENTAGE',
                interestRateBasisPoints: 0,
                isActive: true,
                isDefault: false,
                minCompletedInstallments: 0,
                name: '__TEST-Covered Dates Formula',
                organizationId: TEST_PRIMARY_ORGANIZATION_ID,
                partialCreditPolicy: 'CARRY_FORWARD',
                paymentFrequency: 'DAILY',
                publicId: uuidv7(),
                renewalSettlementMethod: 'COMPLETED_INSTALLMENT_BALANCE',
                roundingMode: 'HALF_UP',
                termDays: 7,
                timezone: 'Asia/Manila',
                version: 1,
            })
            .returning({ id: dbSchema.loanFormulaProfile.id })
        const product = await postTestingRequest('/api/loans/product/create', {
            body: {
                formulaProfilePublicId: (
                    await db
                        .select({
                            publicId: dbSchema.loanFormulaProfile.publicId,
                        })
                        .from(dbSchema.loanFormulaProfile)
                        .where(eq(dbSchema.loanFormulaProfile.id, profile!.id))
                )[0]!.publicId,
                idempotencyKey: uuidv7(),
                maximumPrincipalMinor: 100_000_00,
                minimumPrincipalMinor: 100_00,
                name: '__TEST-Covered Dates Product',
            },
            cookie: ownerCookie,
        })
        expect(product.status).toBe(201)
        const productJson =
            await product.json<TApiResponseOk<{ publicId: string }>>()
        const coverageLoanId = await createActiveLoan(
            70_000,
            productJson.data.publicId,
        )
        const selectedDates = [
            '2026-10-11',
            '2026-10-12',
            '2026-10-14',
            '2026-10-15',
            '2026-10-16',
        ]
        const allocatedDates = selectedDates
        const draft = {
            amountReceivedMinor: 50_000,
            coveredDates: selectedDates,
            loanPublicId: coverageLoanId,
            paymentDate: '2026-10-16',
            paymentMethod: 'CASH',
        }

        for (const coveredDates of [
            [],
            [
                '2026-10-11',
                '2026-10-11',
            ],
            ['2026-02-30'],
            Array.from({ length: 1001 }, () => '2026-10-11'),
        ]) {
            const response = await postTestingRequest('/api/payments/quote', {
                body: { ...draft, coveredDates },
                cookie: ownerCookie,
            })
            expect(response.status).toBe(400)
            expect((await response.json<TApiResponseError>()).error.code).toBe(
                'DATA_VALIDATION',
            )
        }
        for (const [
            changes,
            message,
        ] of [
            [
                { coveredDates: ['2026-11-01'] },
                'Paid, waived, and unavailable installment dates cannot be selected. Refresh the schedule and select unpaid dates.',
            ],
        ] as const) {
            for (const action of [
                'quote',
                'create',
            ]) {
                const response = await postTestingRequest(
                    `/api/payments/${action}`,
                    {
                        body: {
                            ...draft,
                            ...changes,
                            ...(action === 'create'
                                ? { idempotencyKey: uuidv7() }
                                : {}),
                        },
                        cookie: ownerCookie,
                    },
                )
                expect(response.status).toBe(409)
                const error = (await response.json<TApiResponseError>()).error
                expect(error.code).toBe('CONFLICT')
                expect(error.message).toBe(message)
            }
        }
        const [loanBefore] = await db
            .select({
                id: dbSchema.loan.id,
                total: dbSchema.loan.totalAmountPaidMinor,
            })
            .from(dbSchema.loan)
            .where(eq(dbSchema.loan.publicId, coverageLoanId))
        expect(loanBefore!.total).toBe(0)
        expect(
            await db
                .select({ id: dbSchema.payment.id })
                .from(dbSchema.payment)
                .where(eq(dbSchema.payment.loanId, loanBefore!.id)),
        ).toEqual([])

        const quote = await postTestingRequest('/api/payments/quote', {
            body: draft,
            cookie: ownerCookie,
        })
        const quoteJson = await quote.json<
            TApiResponseOk<{
                allocations: {
                    dueDate: string
                    allocatedAmountMinor: number
                }[]
                completedInstallmentsAfterPayment: number
                remainingInstallmentsAfterPayment: number
                actualOutstandingBalanceAfterPaymentMinor: number
            }>
        >()
        expect(quote.status).toBe(200)
        expect(quoteJson.data.allocations.map((item) => item.dueDate)).toEqual(
            allocatedDates,
        )
        expect(
            quoteJson.data.allocations.map((item) => item.allocatedAmountMinor),
        ).toEqual([
            10_000,
            10_000,
            10_000,
            10_000,
            10_000,
        ])
        expect(quoteJson.data).toMatchObject({
            completedInstallmentsAfterPayment: 5,
            remainingInstallmentsAfterPayment: 2,
            actualOutstandingBalanceAfterPaymentMinor: 20_000,
        })
        const input = { ...draft, idempotencyKey: uuidv7() }
        const posted = await postTestingRequest('/api/payments/create', {
            body: input,
            cookie: ownerCookie,
        })
        const postedJson = await posted.json<
            TApiResponseOk<{
                publicId: string
                allocations: { dueDate: string }[]
                payments: {
                    publicId: string
                    amountReceivedMinor: number
                    allocations: { dueDate: string }[]
                }[]
            }>
        >()
        expect(posted.status).toBe(201)
        expect(postedJson.data.allocations.map((item) => item.dueDate)).toEqual(
            allocatedDates,
        )
        const replay = await postTestingRequest('/api/payments/create', {
            body: input,
            cookie: ownerCookie,
        })
        expect(replay.status).toBe(200)
        expect(
            (await replay.json<TApiResponseOk<{ publicId: string }>>()).data
                .publicId,
        ).toBe(postedJson.data.publicId)
        const [paymentRow] = await db
            .select({ id: dbSchema.payment.id })
            .from(dbSchema.payment)
            .where(eq(dbSchema.payment.publicId, postedJson.data.publicId))
        expect(
            await db
                .select({ id: dbSchema.paymentAllocation.id })
                .from(dbSchema.paymentAllocation)
                .where(
                    eq(dbSchema.paymentAllocation.paymentId, paymentRow!.id),
                ),
        ).toHaveLength(5)
        expect(
            await db
                .select({ id: dbSchema.cashTransaction.id })
                .from(dbSchema.cashTransaction)
                .where(eq(dbSchema.cashTransaction.paymentId, paymentRow!.id)),
        ).toHaveLength(1)
        const installments = await db
            .select({
                date: dbSchema.loanInstallment.dueDate,
                paid: dbSchema.loanInstallment.amountPaidMinor,
            })
            .from(dbSchema.loanInstallment)
            .where(eq(dbSchema.loanInstallment.loanId, loanBefore!.id))
        expect(
            installments
                .filter((item) => allocatedDates.includes(item.date))
                .map((item) => item.paid),
        ).toEqual([
            10_000,
            10_000,
            10_000,
            10_000,
            10_000,
        ])
        expect(
            installments
                .filter((item) => !allocatedDates.includes(item.date))
                .map((item) => item.paid),
        ).toEqual([
            0,
            0,
        ])
        for (const action of [
            'quote',
            'create',
        ]) {
            const stale = await postTestingRequest(`/api/payments/${action}`, {
                body: {
                    ...draft,
                    ...(action === 'create'
                        ? { idempotencyKey: uuidv7() }
                        : {}),
                },
                cookie: ownerCookie,
            })
            expect(stale.status).toBe(409)
            expect((await stale.json<TApiResponseError>()).error.code).toBe(
                'CONFLICT',
            )
        }
        const second = await postTestingRequest('/api/payments/create', {
            body: {
                ...draft,
                coveredDates: ['2026-10-10'],
                amountReceivedMinor: 10_000,
                idempotencyKey: uuidv7(),
            },
            cookie: ownerCookie,
        })
        expect(second.status).toBe(201)
        const secondJson =
            await second.json<TApiResponseOk<{ publicId: string }>>()
        expect(
            (
                await postTestingRequest(
                    `/api/payments/${secondJson.data.publicId}/reverse`,
                    {
                        body: { reason: '__TEST-Coverage reversal' },
                        cookie: ownerCookie,
                    },
                )
            ).status,
        ).toBe(200)
        const [restored] = await db
            .select({
                completed: dbSchema.loan.completedInstallmentCount,
                outstanding: dbSchema.loan.actualOutstandingBalanceMinor,
                status: dbSchema.loan.status,
            })
            .from(dbSchema.loan)
            .where(eq(dbSchema.loan.id, loanBefore!.id))
        expect(restored).toEqual({
            completed: 5,
            outstanding: 20_000,
            status: 'ACTIVE',
        })
        expect(postedJson.data.payments).toHaveLength(5)
        expect(
            new Set(postedJson.data.payments.map((item) => item.publicId)).size,
        ).toBe(5)
        expect(
            (
                await postTestingRequest(
                    `/api/payments/${postedJson.data.publicId}/reverse`,
                    {
                        body: {
                            reason: '__TEST-Receipt must not reverse every date',
                        },
                        cookie: ownerCookie,
                    },
                )
            ).status,
        ).toBe(409)
        for (const dated of postedJson.data.payments) {
            expect(
                (
                    await postTestingRequest(
                        `/api/payments/${dated.publicId}/reverse`,
                        {
                            body: {
                                reason: '__TEST-Individual coverage reversal',
                            },
                            cookie: ownerCookie,
                        },
                    )
                ).status,
            ).toBe(200)
        }
        const [reset] = await db
            .select({
                completed: dbSchema.loan.completedInstallmentCount,
                outstanding: dbSchema.loan.actualOutstandingBalanceMinor,
            })
            .from(dbSchema.loan)
            .where(eq(dbSchema.loan.id, loanBefore!.id))
        expect(reset).toEqual({ completed: 0, outstanding: 70_000 })
    })

    it('reads a full 100-payment page and allocations within D1 parameter and query limits', async () => {
        const db = dbClient(env.LOANMSBOFC_D1)
        const [original] = await db
            .select()
            .from(dbSchema.payment)
            .where(
                and(
                    eq(
                        dbSchema.payment.organizationId,
                        TEST_PRIMARY_ORGANIZATION_ID,
                    ),
                    eq(dbSchema.payment.publicId, paymentPublicId),
                ),
            )
            .limit(1)
        expect(original).toBeDefined()
        const [installment] = await db
            .select()
            .from(dbSchema.loanInstallment)
            .where(
                and(
                    eq(
                        dbSchema.loanInstallment.organizationId,
                        TEST_PRIMARY_ORGANIZATION_ID,
                    ),
                    eq(dbSchema.loanInstallment.loanId, original!.loanId),
                ),
            )
            .orderBy(asc(dbSchema.loanInstallment.installmentNumber))
            .limit(1)
        // Each fixture is a separate statement to respect D1's 100-bind limit.
        const { id: _id, ...base } = original!
        const ids = Array.from({ length: 100 }, () => uuidv7())
        const inserts = ids.map((publicId, index) =>
            db
                .insert(dbSchema.payment)
                .values({
                    ...base,
                    publicId,
                    paymentNumber: `__TEST-PERF-${publicId}`,
                    idempotencyKey: uuidv7(),
                    amountReceivedMinor: 1,
                    amountAllocatedMinor: 1,
                    unallocatedMinor: 0,
                    status: 'POSTED',
                    reversedAt: null,
                    reversedByUserId: null,
                    reversalReason: null,
                    createdAt: new Date(Date.UTC(2099, 0, 1) + index),
                })
                .returning({
                    id: dbSchema.payment.id,
                    publicId: dbSchema.payment.publicId,
                }),
        )
        const [
            first,
            ...remaining
        ] = inserts
        const created = (
            await db.batch([
                first!,
                ...remaining,
            ])
        ).flat()
        const allocations = created.map((record) =>
            db.insert(dbSchema.paymentAllocation).values({
                organizationId: TEST_PRIMARY_ORGANIZATION_ID,
                paymentId: record.id,
                loanInstallmentId: installment!.id,
                allocatedAmountMinor: 1,
                amountPaidBeforeMinor: 0,
                statusBefore: 'UPCOMING',
            }),
        )
        const [
            firstAllocation,
            ...remainingAllocations
        ] = allocations
        await db.batch([
            firstAllocation!,
            ...remainingAllocations,
        ])

        const traced = await traceQueryRequest(
            '/api/payments/readMany',
            {
                filters: { loanPublicId, status: 'POSTED' },
                limit: 100,
                offset: 0,
                sortOrder: 'desc',
            },
            ownerCookie,
        )
        expect(traced.response.status).toBe(200)
        const page = await traced.response.json<
            TApiResponsePaginatedOk<
                {
                    publicId: string
                    allocations: {
                        allocatedAmountMinor: number
                        installmentNumber: number
                    }[]
                }[]
            >
        >()
        expect(page.data.map((record) => record.publicId)).toEqual(
            [...ids].reverse(),
        )
        expect(
            page.data.every(
                (record) =>
                    record.allocations.length === 1 &&
                    record.allocations[0]?.allocatedAmountMinor === 1 &&
                    record.allocations[0]?.installmentNumber ===
                        installment!.installmentNumber,
            ),
        ).toBe(true)
        expect(
            page.data.every(
                (record) =>
                    !('id' in record) &&
                    !('organizationId' in record) &&
                    !('paymentId' in record.allocations[0]!),
            ),
        ).toBe(true)
        expect(
            traced.statements.filter((query) => /from "payment"/i.test(query)),
        ).toHaveLength(2)
        expect(
            traced.statements.filter((query) =>
                /from "payment_allocation"/i.test(query),
            ),
        ).toHaveLength(2)
        expect(Math.max(...traced.boundParameters)).toBe(100)
    })

    it('lists the newest covered dates first before pagination even when an older date was collected later', async () => {
        const publicId = await createActiveLoan(100_000)
        await setTestLoanSchedule(publicId, '2026-11-19')
        const ids: string[] = []
        for (const coveredDate of [
            '2026-11-20',
            '2026-11-19',
        ]) {
            const response = await postTestingRequest('/api/payments/create', {
                body: {
                    loanPublicId: publicId,
                    coveredDates: [coveredDate],
                    amountReceivedMinor: 60_000,
                    paymentDate: '2026-11-21',
                    paymentMethod: 'CASH',
                    idempotencyKey: uuidv7(),
                },
                cookie: ownerCookie,
            })
            expect(response.status).toBe(201)
            ids.push(
                (await response.json<TApiResponseOk<TPaymentReceipt>>()).data
                    .publicId,
            )
        }
        for (const offset of [
            0,
            1,
        ]) {
            const response = await queryTestingRequest(
                '/api/payments/readMany',
                {
                    filters: { loanPublicId: publicId },
                    limit: 1,
                    offset,
                    sortOrder: 'desc',
                },
                { cookie: ownerCookie },
            )
            const result =
                await response.json<TApiResponsePaginatedOk<TPaymentRecord[]>>()
            expect(result.count).toBe(2)
            expect(result.data.map((item) => item.publicId)).toEqual([
                ids[offset],
            ])
            expect(result.data[0]?.allocations[0]?.dueDate).toBe(
                offset === 0 ? '2026-11-20' : '2026-11-19',
            )
        }
        const ascending = await queryTestingRequest(
            '/api/payments/readMany',
            { filters: { loanPublicId: publicId }, sortOrder: 'asc' },
            { cookie: ownerCookie },
        )
        expect(
            (
                await ascending.json<
                    TApiResponsePaginatedOk<TPaymentRecord[]>
                >()
            ).data.map((item) => item.publicId),
        ).toEqual([...ids].reverse())
    })

    it('creates real per-date payments atomically and reverses/reposts principal independently of later interest', async () => {
        const publicId = await createActiveLoan(100_000)
        const input = {
            amountReceivedMinor: 120_000,
            loanPublicId: publicId,
            paymentDate: '2026-10-11',
            paymentMethod: 'CASH',
            idempotencyKey: uuidv7(),
        }
        const responses = await Promise.all(
            [
                0,
                1,
            ].map(() =>
                postTestingRequest('/api/payments/create', {
                    body: input,
                    cookie: ownerCookie,
                }),
            ),
        )
        expect(responses.map((response) => response.status).toSorted()).toEqual(
            [
                200,
                201,
            ],
        )
        const bodies = await Promise.all(
            responses.map((response) =>
                response.json<TApiResponseOk<TPaymentReceipt>>(),
            ),
        )
        expect(bodies[0]!.data).toEqual(bodies[1]!.data)
        const receipt = bodies[0]!.data
        expect(receipt.payments).toHaveLength(2)
        expect(
            receipt.payments.map((item) => item.amountReceivedMinor),
        ).toEqual([
            60_000,
            60_000,
        ])
        expect(
            receipt.payments.map((item) =>
                item.allocations.map((allocation) => allocation.dueDate),
            ),
        ).toEqual([
            ['2026-10-10'],
            ['2026-10-11'],
        ])
        expect(
            new Set([
                receipt.publicId,
                ...receipt.payments.map((item) => item.publicId),
            ]).size,
        ).toBe(3)
        const changed = await postTestingRequest('/api/payments/create', {
            body: { ...input, amountReceivedMinor: 60_000 },
            cookie: ownerCookie,
        })
        expect(changed.status).toBe(409)
        const history = await queryTestingRequest(
            '/api/payments/readMany',
            {
                filters: { loanPublicId: publicId },
                limit: 100,
                offset: 0,
                sortOrder: 'asc',
            },
            { cookie: ownerCookie },
        )
        const rows =
            await history.json<TApiResponsePaginatedOk<TPaymentRecord[]>>()
        expect(rows.count).toBe(2)
        expect(rows.data.map((item) => item.publicId)).toEqual(
            receipt.payments.map((item) => item.publicId),
        )
        const forbidden = await postTestingRequest(
            `/api/payments/${receipt.payments[0]!.publicId}/reverse`,
            {
                body: { reason: '__TEST-Unauthorized individual reversal' },
                cookie: memberCookie,
            },
        )
        expect(forbidden.status).toBe(403)
        expect(
            (
                await postTestingRequest(
                    `/api/payments/${receipt.publicId}/reverse`,
                    {
                        body: { reason: '__TEST-Do not reverse receipt' },
                        cookie: ownerCookie,
                    },
                )
            ).status,
        ).toBe(409)
        expect(
            (
                await postTestingRequest(
                    `/api/payments/${receipt.payments[0]!.publicId}/reverse`,
                    {
                        body: { reason: '__TEST-Reverse only the first date' },
                        cookie: ownerCookie,
                    },
                )
            ).status,
        ).toBe(200)
        const db = dbClient(env.LOANMSBOFC_D1)
        const [loan] = await db
            .select()
            .from(dbSchema.loan)
            .where(eq(dbSchema.loan.publicId, publicId))
        expect(loan).toMatchObject({
            totalAmountPaidMinor: 60_000,
            completedInstallmentCount: 1,
            actualOutstandingBalanceMinor: 60_000,
        })
        const installments = await db
            .select({ paid: dbSchema.loanInstallment.amountPaidMinor })
            .from(dbSchema.loanInstallment)
            .where(eq(dbSchema.loanInstallment.loanId, loan!.id))
            .orderBy(asc(dbSchema.loanInstallment.installmentNumber))
        expect(installments).toEqual([
            { paid: 0 },
            { paid: 60_000 },
        ])
        const replay = await postTestingRequest('/api/payments/create', {
            body: input,
            cookie: ownerCookie,
        })
        expect(
            (await replay.json<TApiResponseOk<TPaymentReceipt>>()).data,
        ).toEqual(receipt)
        expect(
            (
                await postTestingRequest(
                    `/api/payments/${receipt.payments[0]!.publicId}/reverse`,
                    {
                        body: { reason: '__TEST-Duplicate reversal' },
                        cookie: ownerCookie,
                    },
                )
            ).status,
        ).toBe(409)
        const repost = await postTestingRequest('/api/payments/create', {
            body: {
                ...input,
                amountReceivedMinor: 60_000,
                coveredDates: ['2026-10-10'],
                idempotencyKey: uuidv7(),
            },
            cookie: ownerCookie,
        })
        expect(repost.status).toBe(201)
        const capital = await db
            .select()
            .from(dbSchema.capitalTransaction)
            .where(eq(dbSchema.capitalTransaction.loanId, loan!.id))
        function net(type: 'PRINCIPAL_COLLECTION' | 'INTEREST_COLLECTION') {
            return capital
                .filter((item) => item.transactionType === type)
                .reduce(
                    (sum, item) =>
                        sum +
                        (item.direction === 'IN'
                            ? item.amountMinor
                            : -item.amountMinor),
                    0,
                )
        }
        expect(net('PRINCIPAL_COLLECTION')).toBe(100_000)
        expect(net('INTEREST_COLLECTION')).toBe(20_000)
        const [settled] = await db
            .select()
            .from(dbSchema.loan)
            .where(eq(dbSchema.loan.id, loan!.id))
        expect(settled).toMatchObject({
            totalAmountPaidMinor: 120_000,
            actualOutstandingBalanceMinor: 0,
        })
    })

    it.each([
        'POSTED',
        'REVERSED',
    ] as const)(
        'backfills a legacy %s receipt without rewriting its money, cash, fund, or audit evidence',
        async (status) => {
            const publicId = await createActiveLoan(100_000)
            const input = {
                amountReceivedMinor: 120_000,
                loanPublicId: publicId,
                paymentDate: '2026-10-11',
                paymentMethod: 'CASH',
                idempotencyKey: uuidv7(),
            }
            const posted = await postTestingRequest('/api/payments/create', {
                body: input,
                cookie: ownerCookie,
            })
            expect(posted.status).toBe(201)
            const receipt = (
                await posted.json<TApiResponseOk<TPaymentReceipt>>()
            ).data
            const db = dbClient(env.LOANMSBOFC_D1)
            const [parent] = await db
                .select()
                .from(dbSchema.payment)
                .where(eq(dbSchema.payment.publicId, receipt.publicId))
            const childIds = (
                await db
                    .select({ id: dbSchema.payment.id })
                    .from(dbSchema.payment)
                    .where(
                        inArray(
                            dbSchema.payment.publicId,
                            receipt.payments.map((item) => item.publicId),
                        ),
                    )
            ).map((item) => item.id)
            // Remove only the derived date records to reproduce the pre-upgrade receipt layout.
            await db
                .delete(dbSchema.paymentAllocation)
                .where(inArray(dbSchema.paymentAllocation.paymentId, childIds))
            await db
                .delete(dbSchema.payment)
                .where(inArray(dbSchema.payment.id, childIds))
            await db
                .delete(dbSchema.paymentReceipt)
                .where(eq(dbSchema.paymentReceipt.paymentId, parent!.id))
            if (status === 'REVERSED') {
                expect(
                    (
                        await postTestingRequest(
                            `/api/payments/${receipt.publicId}/reverse`,
                            {
                                body: {
                                    reason: '__TEST-Legacy whole receipt reversal',
                                },
                                cookie: ownerCookie,
                            },
                        )
                    ).status,
                ).toBe(200)
            }
            const [original] = await db
                .select()
                .from(dbSchema.payment)
                .where(eq(dbSchema.payment.id, parent!.id))
            const cashBefore = await db
                .select()
                .from(dbSchema.cashTransaction)
                .where(eq(dbSchema.cashTransaction.loanId, parent!.loanId))
            const fundBefore = await db
                .select()
                .from(dbSchema.capitalTransaction)
                .where(eq(dbSchema.capitalTransaction.loanId, parent!.loanId))
            const auditBefore = await db
                .select()
                .from(dbSchema.auditTrail)
                .where(
                    eq(
                        dbSchema.auditTrail.organizationId,
                        TEST_PRIMARY_ORGANIZATION_ID,
                    ),
                )
            const originalAllocations = await db
                .select()
                .from(dbSchema.paymentAllocation)
                .where(eq(dbSchema.paymentAllocation.paymentId, parent!.id))
            const migrations = (
                env as Env & {
                    LOANMS_DEFAULT_MIGRATIONS: {
                        name: string
                        queries: string[]
                    }[]
                }
            ).LOANMS_DEFAULT_MIGRATIONS
            const migration = migrations.find((item) =>
                item.name.includes('individual_date_payments'),
            )
            expect(migration).toBeDefined()
            await env.LOANMSBOFC_D1.batch(
                migration!.queries
                    .slice(2)
                    .map((query) => env.LOANMSBOFC_D1.prepare(query)),
            )
            expect(
                (
                    await db
                        .select()
                        .from(dbSchema.payment)
                        .where(eq(dbSchema.payment.id, parent!.id))
                )[0],
            ).toEqual(original)
            expect(
                await db
                    .select()
                    .from(dbSchema.cashTransaction)
                    .where(eq(dbSchema.cashTransaction.loanId, parent!.loanId)),
            ).toEqual(cashBefore)
            expect(
                await db
                    .select()
                    .from(dbSchema.capitalTransaction)
                    .where(
                        eq(dbSchema.capitalTransaction.loanId, parent!.loanId),
                    ),
            ).toEqual(fundBefore)
            expect(
                await db
                    .select()
                    .from(dbSchema.auditTrail)
                    .where(
                        eq(
                            dbSchema.auditTrail.organizationId,
                            TEST_PRIMARY_ORGANIZATION_ID,
                        ),
                    ),
            ).toEqual(auditBefore)
            expect(
                await db
                    .select()
                    .from(dbSchema.paymentAllocation)
                    .where(
                        eq(dbSchema.paymentAllocation.paymentId, parent!.id),
                    ),
            ).toEqual(originalAllocations)
            const history = await queryTestingRequest(
                '/api/payments/readMany',
                { filters: { loanPublicId: publicId }, sortOrder: 'asc' },
                { cookie: ownerCookie },
            )
            const rows =
                await history.json<TApiResponsePaginatedOk<TPaymentRecord[]>>()
            expect(rows.count).toBe(2)
            expect(
                rows.data.map((item) => ({
                    amount: item.amountReceivedMinor,
                    status: item.status,
                    dates: item.allocations.map(
                        (allocation) => allocation.dueDate,
                    ),
                })),
            ).toEqual([
                { amount: 60_000, status, dates: ['2026-10-10'] },
                { amount: 60_000, status, dates: ['2026-10-11'] },
            ])
            const retry = await postTestingRequest('/api/payments/create', {
                body: input,
                cookie: ownerCookie,
            })
            expect(retry.status).toBe(200)
            const recovered = (
                await retry.json<TApiResponseOk<TPaymentReceipt>>()
            ).data
            expect(recovered.payments.map((item) => item.publicId)).toEqual(
                rows.data.map((item) => item.publicId),
            )
            const reversal = await postTestingRequest(
                `/api/payments/${rows.data[0]!.publicId}/reverse`,
                {
                    body: { reason: '__TEST-Legacy individual date reversal' },
                    cookie: ownerCookie,
                },
            )
            expect(reversal.status).toBe(status === 'POSTED' ? 200 : 409)
            const [other] = await db
                .select()
                .from(dbSchema.payment)
                .where(eq(dbSchema.payment.publicId, rows.data[1]!.publicId))
            expect(other?.status).toBe(status)
        },
    )

    it('keeps concurrent dated reversals from leaving partial cash, allocation, or loan updates', async () => {
        const loanId = await createActiveLoan(100_000)
        const posted = await postTestingRequest('/api/payments/create', {
            body: {
                loanPublicId: loanId,
                amountReceivedMinor: 120_000,
                paymentDate: '2026-10-11',
                paymentMethod: 'CASH',
                idempotencyKey: uuidv7(),
            },
            cookie: ownerCookie,
        })
        expect(posted.status).toBe(201)
        const receipt = (await posted.json<TApiResponseOk<TPaymentReceipt>>())
            .data
        const reverse = (id: string) =>
            postTestingRequest(`/api/payments/${id}/reverse`, {
                body: { reason: '__TEST-Concurrent dated reversal' },
                cookie: ownerCookie,
            })
        const attempts = await Promise.all(
            receipt.payments.map((item) => reverse(item.publicId)),
        )
        expect(attempts.some((item) => item.status === 200)).toBe(true)
        expect(
            attempts.every((item) =>
                [
                    200,
                    409,
                ].includes(item.status),
            ),
        ).toBe(true)
        const db = dbClient(env.LOANMSBOFC_D1)
        const [loan] = await db
            .select()
            .from(dbSchema.loan)
            .where(eq(dbSchema.loan.publicId, loanId))
        const winners = attempts.filter((item) => item.status === 200).length
        expect(loan).toMatchObject({
            totalAmountPaidMinor: 120_000 - 60_000 * winners,
            actualOutstandingBalanceMinor: 60_000 * winners,
        })
        const cash = await db
            .select()
            .from(dbSchema.cashTransaction)
            .where(eq(dbSchema.cashTransaction.loanId, loan!.id))
        expect(
            cash.filter((item) => item.transactionType === 'PAYMENT_REVERSAL'),
        ).toHaveLength(winners)
        const allocations = await db
            .select()
            .from(dbSchema.paymentAllocation)
            .innerJoin(
                dbSchema.payment,
                eq(dbSchema.payment.id, dbSchema.paymentAllocation.paymentId),
            )
            .where(
                inArray(
                    dbSchema.payment.publicId,
                    receipt.payments.map((item) => item.publicId),
                ),
            )
        expect(
            allocations.filter(
                (item) => item.payment_allocation.reversedAt !== null,
            ),
        ).toHaveLength(winners)
        for (const [
            index,
            attempt,
        ] of attempts.entries()) {
            if (attempt.status === 409)
                expect(
                    (await reverse(receipt.payments[index]!.publicId)).status,
                ).toBe(200)
        }
        const [restored] = await db
            .select()
            .from(dbSchema.loan)
            .where(eq(dbSchema.loan.id, loan!.id))
        expect(restored).toMatchObject({
            totalAmountPaidMinor: 0,
            actualOutstandingBalanceMinor: 120_000,
            completedInstallmentCount: 0,
        })
        const fund = await db
            .select()
            .from(dbSchema.capitalTransaction)
            .where(eq(dbSchema.capitalTransaction.loanId, loan!.id))
        expect(
            fund
                .filter((item) =>
                    [
                        'PRINCIPAL_COLLECTION',
                        'INTEREST_COLLECTION',
                    ].includes(item.transactionType),
                )
                .reduce(
                    (sum, item) =>
                        sum +
                        (item.direction === 'IN'
                            ? item.amountMinor
                            : -item.amountMinor),
                    0,
                ),
        ).toBe(0)
        const restoredInstallments = await db
            .select()
            .from(dbSchema.loanInstallment)
            .where(eq(dbSchema.loanInstallment.loanId, loan!.id))
        expect(
            restoredInstallments.map((item) => item.amountPaidMinor),
        ).toEqual([
            0,
            0,
        ])
    })

    it('rolls back every payment and financial update if a dated payment cannot be stored', async () => {
        const loanPublicId = await createActiveLoan(100_000)
        const db = dbClient(env.LOANMSBOFC_D1)
        const [before] = await db
            .select()
            .from(dbSchema.loan)
            .where(eq(dbSchema.loan.publicId, loanPublicId))
        const auditBefore = await db.select().from(dbSchema.auditTrail)
        const installmentsBefore = await db
            .select()
            .from(dbSchema.loanInstallment)
            .where(eq(dbSchema.loanInstallment.loanId, before!.id))
        const cashBefore = await db
            .select()
            .from(dbSchema.cashTransaction)
            .where(eq(dbSchema.cashTransaction.loanId, before!.id))
        const capitalBefore = await db
            .select()
            .from(dbSchema.capitalTransaction)
            .where(eq(dbSchema.capitalTransaction.loanId, before!.id))
        const input = {
            loanPublicId,
            amountReceivedMinor: 120_000,
            paymentDate: '2026-10-11',
            paymentMethod: 'CASH',
            idempotencyKey: uuidv7(),
        }
        await env.LOANMSBOFC_D1.prepare(
            "CREATE TRIGGER __test_fail_dated_payment BEFORE INSERT ON payment_receipt_item BEGIN SELECT RAISE(ABORT, '__TEST-Date storage failure'); END",
        ).run()
        try {
            const failed = await postTestingRequest('/api/payments/create', {
                body: input,
                cookie: ownerCookie,
            })
            expect(failed.status).toBe(500)
            expect(failed.headers.get('audit-event-recorded')).toBeNull()
        } finally {
            await env.LOANMSBOFC_D1.prepare(
                'DROP TRIGGER __test_fail_dated_payment',
            ).run()
        }
        expect(
            (
                await db
                    .select()
                    .from(dbSchema.loan)
                    .where(eq(dbSchema.loan.id, before!.id))
            )[0],
        ).toEqual(before)
        expect(
            await db
                .select()
                .from(dbSchema.payment)
                .where(eq(dbSchema.payment.loanId, before!.id)),
        ).toEqual([])
        expect(
            await db
                .select()
                .from(dbSchema.loanInstallment)
                .where(eq(dbSchema.loanInstallment.loanId, before!.id)),
        ).toEqual(installmentsBefore)
        expect(
            await db
                .select()
                .from(dbSchema.cashTransaction)
                .where(eq(dbSchema.cashTransaction.loanId, before!.id)),
        ).toEqual(cashBefore)
        expect(
            await db
                .select()
                .from(dbSchema.capitalTransaction)
                .where(eq(dbSchema.capitalTransaction.loanId, before!.id)),
        ).toEqual(capitalBefore)
        expect(await db.select().from(dbSchema.auditTrail)).toEqual(auditBefore)
        const retried = await postTestingRequest('/api/payments/create', {
            body: input,
            cookie: ownerCookie,
        })
        expect(retried.status).toBe(201)
        expect(
            (await retried.json<TApiResponseOk<TPaymentReceipt>>()).data
                .payments,
        ).toHaveLength(2)
    })

    it('preserves partial-payment reversal order after historical allocations are copied', async () => {
        const loanId = await createActiveLoan(100_000)
        const parent = await seedLegacyPayment(loanId, 80_000)
        const last = await seedLegacyPayment(loanId, 40_000)
        const db = dbClient(env.LOANMSBOFC_D1)
        const migrations = (
            env as Env & {
                LOANMS_DEFAULT_MIGRATIONS: { name: string; queries: string[] }[]
            }
        ).LOANMS_DEFAULT_MIGRATIONS
        const migration = migrations.find((item) =>
            item.name.includes('individual_date_payments'),
        )!
        await env.LOANMSBOFC_D1.batch(
            migration.queries
                .slice(2)
                .map((query) => env.LOANMSBOFC_D1.prepare(query)),
        )
        const history = await queryTestingRequest(
            '/api/payments/readMany',
            { filters: { loanPublicId: loanId }, sortOrder: 'asc' },
            { cookie: ownerCookie },
        )
        const rows = (
            await history.json<TApiResponsePaginatedOk<TPaymentRecord[]>>()
        ).data
        const partial = rows.find(
            (item) => item.amountAllocatedMinor === 20_000,
        )!
        expect(partial).toBeDefined()
        const reverse = (id: string) =>
            postTestingRequest(`/api/payments/${id}/reverse`, {
                body: { reason: '__TEST-Historical partial reversal order' },
                cookie: ownerCookie,
            })
        expect((await reverse(partial.publicId)).status).toBe(409)
        expect((await reverse(last.publicId)).status).toBe(200)
        expect((await reverse(partial.publicId)).status).toBe(200)
        const [loan] = await db
            .select()
            .from(dbSchema.loan)
            .where(eq(dbSchema.loan.id, parent!.loanId))
        expect(loan).toMatchObject({
            totalAmountPaidMinor: 60_000,
            actualOutstandingBalanceMinor: 60_000,
        })
    })

    it('repairs legacy daily dates without changing payments, amounts, or weekly dates', async () => {
        const publicId = await createActiveLoan(100_000)
        const weeklyPublicId = await createActiveLoan(100_000)
        const manualPublicId = await createActiveLoan(100_000)
        await setTestLoanSchedule(
            manualPublicId,
            addTestCalendarDays(currentManilaDate(), 1),
        )
        const paid = await postTestingRequest('/api/payments/create', {
            body: {
                amountReceivedMinor: 60_000,
                idempotencyKey: uuidv7(),
                loanPublicId: publicId,
                paymentDate: '2026-10-10',
                paymentMethod: 'CASH',
            },
            cookie: ownerCookie,
        })
        expect(paid.status).toBe(201)
        const db = dbClient(env.LOANMSBOFC_D1)
        const [manualLoan] = await db
            .select()
            .from(dbSchema.loan)
            .where(eq(dbSchema.loan.publicId, manualPublicId))
        const [manualInstallment] = await db
            .select()
            .from(dbSchema.loanInstallment)
            .where(eq(dbSchema.loanInstallment.loanId, manualLoan!.id))
            .orderBy(asc(dbSchema.loanInstallment.installmentNumber))
        const manual = await postTestingRequest('/api/payments/pass', {
            body: {
                loanPublicId: manualPublicId,
                loanInstallmentPublicId: manualInstallment!.publicId,
                idempotencyKey: uuidv7(),
            },
            cookie: ownerCookie,
        })
        expect(manual.status).toBe(200)
        await db
            .update(dbSchema.loanCollectionPass)
            .set({ source: 'LEGACY' })
            .where(eq(dbSchema.loanCollectionPass.loanId, manualLoan!.id))
        const [dailyLoan] = await db
            .select()
            .from(dbSchema.loan)
            .where(eq(dbSchema.loan.publicId, publicId))
        const [weeklyLoan] = await db
            .select()
            .from(dbSchema.loan)
            .where(eq(dbSchema.loan.publicId, weeklyPublicId))
        const before = await db
            .select()
            .from(dbSchema.loanInstallment)
            .where(eq(dbSchema.loanInstallment.loanId, dailyLoan!.id))
            .orderBy(asc(dbSchema.loanInstallment.installmentNumber))
        const allocationsBefore = await db
            .select()
            .from(dbSchema.paymentAllocation)
            .where(
                inArray(
                    dbSchema.paymentAllocation.loanInstallmentId,
                    before.map((item) => item.id),
                ),
            )
        await db
            .update(dbSchema.loanInstallment)
            .set({ dueDate: '2026-10-20' })
            .where(eq(dbSchema.loanInstallment.loanId, dailyLoan!.id))
        await db
            .update(dbSchema.loan)
            .set({ expectedCompletionDate: '2026-10-20' })
            .where(eq(dbSchema.loan.id, dailyLoan!.id))
        await db
            .update(dbSchema.loan)
            .set({ paymentFrequency: 'WEEKLY' })
            .where(eq(dbSchema.loan.id, weeklyLoan!.id))
        await db
            .update(dbSchema.loanInstallment)
            .set({
                dueDate: '2026-10-20',
                paymentFrequency: 'WEEKLY',
            })
            .where(eq(dbSchema.loanInstallment.loanId, weeklyLoan!.id))
        const weeklyBefore = await db
            .select()
            .from(dbSchema.loanInstallment)
            .where(eq(dbSchema.loanInstallment.loanId, weeklyLoan!.id))

        const migrations = (
            env as Env & {
                LOANMS_DEFAULT_MIGRATIONS: { name: string; queries: string[] }[]
            }
        ).LOANMS_DEFAULT_MIGRATIONS
        const migration = migrations.find((entry) =>
            entry.name.includes('fixed_daily_collection_dates'),
        )
        expect(migration).toBeDefined()
        // The schema ALTER is already applied by setup; exercise its data upgrade.
        await env.LOANMSBOFC_D1.batch(
            migration!.queries
                .slice(1)
                .map((query) => env.LOANMSBOFC_D1.prepare(query)),
        )

        expect(
            await db
                .select()
                .from(dbSchema.loanInstallment)
                .where(eq(dbSchema.loanInstallment.loanId, dailyLoan!.id))
                .orderBy(asc(dbSchema.loanInstallment.installmentNumber)),
        ).toEqual(before)
        expect(
            await db
                .select()
                .from(dbSchema.paymentAllocation)
                .where(
                    inArray(
                        dbSchema.paymentAllocation.loanInstallmentId,
                        before.map((item) => item.id),
                    ),
                ),
        ).toEqual(allocationsBefore)
        expect(
            await db
                .select()
                .from(dbSchema.loanInstallment)
                .where(eq(dbSchema.loanInstallment.loanId, weeklyLoan!.id)),
        ).toEqual(weeklyBefore)
        const [repairedLoan] = await db
            .select()
            .from(dbSchema.loan)
            .where(eq(dbSchema.loan.id, dailyLoan!.id))
        expect(repairedLoan).toEqual(dailyLoan)
        const [recoveredManualPass] = await db
            .select({ source: dbSchema.loanCollectionPass.source })
            .from(dbSchema.loanCollectionPass)
            .where(eq(dbSchema.loanCollectionPass.loanId, manualLoan!.id))
        expect(recoveredManualPass?.source).toBe('MANUAL')
    })
})
