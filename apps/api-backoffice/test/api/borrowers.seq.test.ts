import { dbClient, dbSchema } from '@loanms/database/d1'
import type {
    TApiResponseError,
    TApiResponseOk,
    TApiResponsePaginatedOk,
} from '@loanms/types/shared'
import { env } from 'cloudflare:workers'
import { and, eq, inArray } from 'drizzle-orm'
import { v7 as uuidv7 } from 'uuid'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
    getTestingRequest,
    postTestingRequest,
    queryTestingRequest,
    seedTestingCookieForOrganization,
    seedTestingCookies,
    TEST_ISOLATED_ORGANIZATION_ID,
    TEST_OWNER_USER_ID,
    TEST_PRIMARY_ORGANIZATION_ID,
} from '../utilities.js'
import { traceQueryRequest } from './queryPerformance.shared.js'

type TBorrower = {
    addressLine: string
    barangay: string
    birthDate: null | string
    borrowerNumber: string
    cityMunicipality: string
    emergencyContactName: null | string
    emergencyContactNumber: null | string
    emergencyContactRelationship: null | string
    fullName: string
    postalCode: null | string
    province: string
    paymentTag: 'BAD_PAYER' | 'GOOD_PAYER' | 'SCAMMER'
    paymentTagSource: 'MANUAL_OVERRIDE' | 'SYSTEM'
    publicId: string
    status: 'ACTIVE' | 'ARCHIVED' | 'BLOCKED' | 'INACTIVE'
    systemPaymentTag: 'BAD_PAYER' | 'GOOD_PAYER' | 'SCAMMER'
}

const borrowerInput = {
    addressLine: '1 __TEST-Borrower Street',
    barangay: '__TEST Barangay',
    cityMunicipality: '__TEST City',
    contactNumber: '+639171234567',
    fullName: '__TEST BORROWER PRIMARY',
    gender: 'PREFER_NOT_TO_SAY' as const,
    province: '__TEST Province',
}
const { fullName: _fullName, ...legacyBorrowerFields } = borrowerInput
const legacyBorrowerInput = {
    ...legacyBorrowerFields,
    birthDate: '1990-01-01',
    emergencyContactName: '__TEST Emergency',
    emergencyContactNumber: '+639179999999',
    emergencyContactRelationship: 'SIBLING',
    firstName: '__TEST BORROWER',
    lastName: 'PRIMARY',
}
const objectStorageId = 'TESTBorrowerDocumentObject001'
let borrowerPublicId: string
let deletionCompanyFundPublicId: string
let deletionFormulaProfilePublicId: string
let deletionLoanProductPublicId: string
let duplicateBorrowerPublicId: string
let minimalBorrowerPublicId: string
let db: ReturnType<typeof dbClient>
let isolatedOwnerCookie: string
let memberCookie: string
let ownerCookie: string
const performanceBorrowerIds: string[] = []

beforeAll(async () => {
    db = dbClient(env.LOANMSBOFC_D1)
    ;[
        ownerCookie,
        memberCookie,
    ] = await seedTestingCookies()
    isolatedOwnerCookie = await seedTestingCookieForOrganization(
        TEST_OWNER_USER_ID,
        TEST_ISOLATED_ORGANIZATION_ID,
        { db },
    )
    await db.insert(dbSchema.objectStorage).values({
        hashSha256: 'a'.repeat(64),
        id: objectStorageId,
        isPublic: false,
        isUploaded: true,
        organizationId: TEST_PRIMARY_ORGANIZATION_ID,
        size: 1,
    })
})

afterAll(async () => {
    const borrowerPublicIds = [
        borrowerPublicId,
        duplicateBorrowerPublicId,
        minimalBorrowerPublicId,
        ...performanceBorrowerIds,
    ].filter(Boolean)
    if (borrowerPublicIds.length > 0) {
        const borrowers = await db
            .select({ id: dbSchema.borrower.id })
            .from(dbSchema.borrower)
            .where(
                and(
                    eq(
                        dbSchema.borrower.organizationId,
                        TEST_PRIMARY_ORGANIZATION_ID,
                    ),
                    inArray(dbSchema.borrower.publicId, borrowerPublicIds),
                ),
            )
        if (borrowers.length > 0) {
            await db.delete(dbSchema.borrowerDocument).where(
                inArray(
                    dbSchema.borrowerDocument.borrowerId,
                    borrowers.map((borrower) => borrower.id),
                ),
            )
            await db.delete(dbSchema.borrowerPaymentTagHistory).where(
                inArray(
                    dbSchema.borrowerPaymentTagHistory.borrowerId,
                    borrowers.map((borrower) => borrower.id),
                ),
            )
        }
        await db
            .delete(dbSchema.borrower)
            .where(inArray(dbSchema.borrower.publicId, borrowerPublicIds))
    }
    await db
        .delete(dbSchema.objectStorage)
        .where(eq(dbSchema.objectStorage.id, objectStorageId))
    if (deletionLoanProductPublicId) {
        await db
            .delete(dbSchema.loanProduct)
            .where(
                eq(dbSchema.loanProduct.publicId, deletionLoanProductPublicId),
            )
    }
    if (deletionFormulaProfilePublicId) {
        await db
            .delete(dbSchema.loanFormulaProfile)
            .where(
                eq(
                    dbSchema.loanFormulaProfile.publicId,
                    deletionFormulaProfilePublicId,
                ),
            )
    }
    if (deletionCompanyFundPublicId) {
        await db
            .delete(dbSchema.companyFund)
            .where(
                eq(dbSchema.companyFund.publicId, deletionCompanyFundPublicId),
            )
    }
})

describe('Borrower management API', () => {
    it('accepts a single-part name and optional address fields', async () => {
        const response = await postTestingRequest('/api/borrowers/create', {
            body: {
                addressLine: '',
                contactNumber: '09180000007',
                fullName: '李',
                gender: 'PREFER_NOT_TO_SAY',
                idempotencyKey: uuidv7(),
                province: '',
            },
            cookie: ownerCookie,
        })
        const responseJson = await response.json<
            TApiResponseOk<{
                borrower: TBorrower
                duplicateCandidates: TBorrower[]
            }>
        >()
        expect(response.status).toBe(201)
        minimalBorrowerPublicId = responseJson.data.borrower.publicId
        expect(responseJson.data.borrower).toMatchObject({
            addressLine: '',
            barangay: '',
            cityMunicipality: '',
            fullName: '李',
            postalCode: null,
            province: '',
        })
    })

    it('creates a borrower without a loan, warns instead of blocking a duplicate, and replays idempotently', async () => {
        const idempotencyKey = uuidv7()
        const first = await postTestingRequest('/api/borrowers/create', {
            body: { ...borrowerInput, idempotencyKey },
            cookie: ownerCookie,
        })
        const firstJson = await first.json<
            TApiResponseOk<{
                borrower: TBorrower
                duplicateCandidates: TBorrower[]
            }>
        >()
        borrowerPublicId = firstJson.data.borrower.publicId
        const replay = await postTestingRequest('/api/borrowers/create', {
            body: { ...borrowerInput, idempotencyKey },
            cookie: ownerCookie,
        })
        const duplicate = await postTestingRequest('/api/borrowers/create', {
            body: { ...legacyBorrowerInput, idempotencyKey: uuidv7() },
            cookie: ownerCookie,
        })
        const duplicateJson = await duplicate.json<
            TApiResponseOk<{
                borrower: TBorrower
                duplicateCandidates: TBorrower[]
            }>
        >()
        duplicateBorrowerPublicId = duplicateJson.data.borrower.publicId

        expect(first.status).toBe(201)
        expect(first.headers.get('audit-event-recorded')).toBe('true')
        expect(firstJson.data.borrower).toMatchObject({
            birthDate: null,
            emergencyContactName: null,
            emergencyContactNumber: null,
            emergencyContactRelationship: null,
            fullName: '__TEST BORROWER PRIMARY',
            paymentTag: 'GOOD_PAYER',
            paymentTagSource: 'SYSTEM',
            status: 'ACTIVE',
            systemPaymentTag: 'GOOD_PAYER',
        })
        expect(firstJson.data.borrower.borrowerNumber).toMatch(/^BR-/)
        expect(replay.headers.get('audit-event-recorded')).toBeNull()
        expect(duplicate.status).toBe(201)
        expect(duplicateJson.data.duplicateCandidates).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ publicId: borrowerPublicId }),
            ]),
        )
    })

    it('keeps borrower reads tenant-scoped and lists the no-loan borrower', async () => {
        const [
            list,
            read,
            isolatedRead,
        ] = await Promise.all([
            queryTestingRequest(
                '/api/borrowers/readMany',
                { filters: { search: 'BORROWER PRIMARY' } },
                { cookie: ownerCookie },
            ),
            getTestingRequest(`/api/borrowers/read/${borrowerPublicId}`, {
                cookie: ownerCookie,
            }),
            getTestingRequest(`/api/borrowers/read/${borrowerPublicId}`, {
                cookie: isolatedOwnerCookie,
            }),
        ])
        const listJson = await list.json<{
            data: TBorrower[]
            success: true
        }>()

        expect(list.status).toBe(200)
        expect(listJson.data).toEqual(
            expect.arrayContaining([
                expect.objectContaining({ publicId: borrowerPublicId }),
            ]),
        )
        expect(read.status).toBe(200)
        expect(isolatedRead.status).toBe(404)
    })

    it('registers a tenant-owned document exactly once for an idempotency key', async () => {
        const idempotencyKey = uuidv7()
        const body = {
            borrowerPublicId,
            documentType: 'VALID_ID',
            idempotencyKey,
            objectStorageId,
        }
        const first = await postTestingRequest(
            '/api/borrowers/document/create',
            {
                body,
                cookie: ownerCookie,
            },
        )
        const replay = await postTestingRequest(
            '/api/borrowers/document/create',
            {
                body,
                cookie: ownerCookie,
            },
        )
        const documents = await getTestingRequest(
            `/api/borrowers/document/readMany/${borrowerPublicId}`,
            { cookie: ownerCookie },
        )
        const documentJson = await documents.json<{
            data: { objectStorageId: string }[]
            success: true
        }>()

        expect(first.status).toBe(200)
        expect(first.headers.get('audit-event-recorded')).toBe('true')
        expect(replay.status).toBe(200)
        expect(replay.headers.get('audit-event-recorded')).toBeNull()
        expect(documentJson.data).toEqual([
            expect.objectContaining({ objectStorageId }),
        ])
    })

    it('allows only owner/admin roles to override a payment tag and records the reset', async () => {
        const overrideBody = {
            paymentTag: 'BAD_PAYER',
            publicId: borrowerPublicId,
            reason: '__TEST manual review',
        }
        const denied = await postTestingRequest(
            '/api/borrowers/paymentTag/override',
            {
                body: overrideBody,
                cookie: memberCookie,
            },
        )
        const settings = {
            allowAdvancePayments: true,
            allowPartialPayments: true,
            borrowerTagPolicy: {
                allowManualOverride: false,
                automaticTaggingEnabled: true,
                blockNewLoanForScammer: false,
                daily: {
                    badPayerMaximumMissedInstallments: 6,
                    goodPayerMaximumMissedInstallments: 2,
                    scammerMinimumMissedInstallments: 7,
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
            },
            defaultLoanProductPublicId: null,
            defaultPaymentFrequency: 'DAILY',
            enabledPaymentFrequencies: [
                'DAILY',
                'WEEKLY',
                'MONTHLY',
            ],
            requireRenewalApproval: true,
        }
        await postTestingRequest('/api/settings/update', {
            body: {
                ...settings,
                expectedVersion: 0,
                idempotencyKey: uuidv7(),
            },
            cookie: ownerCookie,
        })
        const policyDenied = await postTestingRequest(
            '/api/borrowers/paymentTag/override',
            {
                body: overrideBody,
                cookie: ownerCookie,
            },
        )
        await postTestingRequest('/api/settings/update', {
            body: {
                ...settings,
                borrowerTagPolicy: {
                    ...settings.borrowerTagPolicy,
                    allowManualOverride: true,
                },
                expectedVersion: 1,
                idempotencyKey: uuidv7(),
            },
            cookie: ownerCookie,
        })
        const override = await postTestingRequest(
            '/api/borrowers/paymentTag/override',
            {
                body: overrideBody,
                cookie: ownerCookie,
            },
        )
        const reset = await postTestingRequest(
            '/api/borrowers/paymentTag/reset',
            {
                body: { publicId: borrowerPublicId },
                cookie: ownerCookie,
            },
        )
        const deniedJson = await denied.json<TApiResponseError>()

        expect(denied.status).toBe(403)
        expect(policyDenied.status).toBe(403)
        expect(deniedJson.error.code).toBe('FORBIDDEN')
        expect(override.headers.get('audit-event-recorded')).toBe('true')
        expect(reset.headers.get('audit-event-recorded')).toBe('true')
        const history = await db
            .select({
                source: dbSchema.borrowerPaymentTagHistory.paymentTagSource,
            })
            .from(dbSchema.borrowerPaymentTagHistory)
        expect(history.map((entry) => entry.source)).toEqual([
            'MANUAL_OVERRIDE',
            'SYSTEM',
        ])
    })

    it('archives rather than deleting the borrower and keeps it historically readable', async () => {
        const archive = await postTestingRequest('/api/borrowers/archive', {
            body: { publicId: borrowerPublicId },
            cookie: ownerCookie,
        })
        const read = await getTestingRequest(
            `/api/borrowers/read/${borrowerPublicId}`,
            {
                cookie: ownerCookie,
            },
        )
        const readJson = await read.json<TApiResponseOk<TBorrower>>()

        expect(archive.headers.get('audit-event-recorded')).toBe('true')
        expect(read.status).toBe(200)
        expect(readJson.data.status).toBe('ARCHIVED')
    })

    it('permanently deletes a borrower and related history after every loan is fully paid', async () => {
        deletionFormulaProfilePublicId = uuidv7()
        deletionCompanyFundPublicId = uuidv7()
        await db.insert(dbSchema.loanFormulaProfile).values({
            allowRenewalPrincipalChange: false,
            effectiveAt: new Date(0),
            finalInstallmentResiduePolicy: 'LAST_INSTALLMENT_ABSORBS_RESIDUE',
            fixedInterestAmountMinor: null,
            installmentCount: 1,
            interestMethod: 'FLAT_PERCENTAGE',
            interestRateBasisPoints: 2_000,
            isActive: true,
            isDefault: false,
            minCompletedInstallments: 0,
            name: '__TEST-Borrower Delete Formula',
            organizationId: TEST_PRIMARY_ORGANIZATION_ID,
            partialCreditPolicy: 'CARRY_FORWARD',
            paymentFrequency: 'DAILY',
            publicId: deletionFormulaProfilePublicId,
            renewalSettlementMethod: 'COMPLETED_INSTALLMENT_BALANCE',
            roundingMode: 'HALF_UP',
            termDays: 1,
            timezone: 'Asia/Manila',
            version: 1,
        })
        await db.insert(dbSchema.companyFund).values({
            currentCapitalMinor: 1_000_000,
            fundName: '__TEST-Borrower Delete Fund',
            isPrimary: true,
            openingCapitalMinor: 1_000_000,
            organizationId: TEST_PRIMARY_ORGANIZATION_ID,
            publicId: deletionCompanyFundPublicId,
        })

        const borrower = await postTestingRequest('/api/borrowers/create', {
            body: {
                ...borrowerInput,
                contactNumber: '+639171234568',
                fullName: '__TEST BORROWER DELETE',
                idempotencyKey: uuidv7(),
            },
            cookie: ownerCookie,
        })
        const borrowerJson =
            await borrower.json<
                TApiResponseOk<{ borrower: { publicId: string } }>
            >()
        const borrowerToDeletePublicId = borrowerJson.data.borrower.publicId

        const product = await postTestingRequest('/api/loans/product/create', {
            body: {
                formulaProfilePublicId: deletionFormulaProfilePublicId,
                idempotencyKey: uuidv7(),
                maximumPrincipalMinor: 10_000_00,
                minimumPrincipalMinor: 1_000_00,
                name: '__TEST-Borrower Delete Product',
            },
            cookie: ownerCookie,
        })
        const productJson =
            await product.json<TApiResponseOk<{ publicId: string }>>()
        deletionLoanProductPublicId = productJson.data.publicId

        const loan = await postTestingRequest('/api/loans/create', {
            body: {
                borrowerPublicId: borrowerToDeletePublicId,
                firstPaymentDate: '2026-10-10',
                idempotencyKey: uuidv7(),
                loanProductPublicId: deletionLoanProductPublicId,
                principalMinor: 1_000_00,
                releaseDate: '2026-10-09',
            },
            cookie: ownerCookie,
        })
        const loanJson = await loan.json<TApiResponseOk<{ publicId: string }>>()
        const loanPublicId = loanJson.data.publicId
        expect(borrower.status).toBe(201)
        expect(product.status).toBe(201)
        expect(loan.status).toBe(201)
        expect(
            (
                await postTestingRequest(`/api/loans/${loanPublicId}/approve`, {
                    body: {},
                    cookie: ownerCookie,
                })
            ).status,
        ).toBe(200)
        expect(
            (
                await postTestingRequest(`/api/loans/${loanPublicId}/release`, {
                    body: {},
                    cookie: ownerCookie,
                })
            ).status,
        ).toBe(200)

        const [storedLoan] = await db
            .select({
                id: dbSchema.loan.id,
                installmentCount: dbSchema.loan.installmentCount,
                totalPayableAmountMinor: dbSchema.loan.totalPayableAmountMinor,
            })
            .from(dbSchema.loan)
            .where(eq(dbSchema.loan.publicId, loanPublicId))
        await db
            .update(dbSchema.loan)
            .set({
                actualOutstandingBalanceMinor: 0,
                completedInstallmentCount: storedLoan!.installmentCount,
                status: 'FULLY_PAID',
                totalAmountPaidMinor: storedLoan!.totalPayableAmountMinor,
            })
            .where(eq(dbSchema.loan.id, storedLoan!.id))

        const deletion = await postTestingRequest('/api/borrowers/delete', {
            body: { publicId: borrowerToDeletePublicId },
            cookie: ownerCookie,
        })
        const [
            remainingBorrower,
            remainingLoan,
            installments,
            cashTransactions,
            capitalTransactions,
        ] = await Promise.all([
            db
                .select({ id: dbSchema.borrower.id })
                .from(dbSchema.borrower)
                .where(
                    eq(dbSchema.borrower.publicId, borrowerToDeletePublicId),
                ),
            db
                .select({ id: dbSchema.loan.id })
                .from(dbSchema.loan)
                .where(eq(dbSchema.loan.publicId, loanPublicId)),
            db
                .select({ id: dbSchema.loanInstallment.id })
                .from(dbSchema.loanInstallment)
                .where(eq(dbSchema.loanInstallment.loanId, storedLoan!.id)),
            db
                .select({ id: dbSchema.cashTransaction.id })
                .from(dbSchema.cashTransaction)
                .where(eq(dbSchema.cashTransaction.loanId, storedLoan!.id)),
            db
                .select({ id: dbSchema.capitalTransaction.id })
                .from(dbSchema.capitalTransaction)
                .where(eq(dbSchema.capitalTransaction.loanId, storedLoan!.id)),
        ])

        expect(deletion.status).toBe(200)
        expect(deletion.headers.get('audit-event-recorded')).toBe('true')
        expect(remainingBorrower).toEqual([])
        expect(remainingLoan).toEqual([])
        expect(installments).toEqual([])
        expect(cashTransactions).toEqual([])
        expect(capitalTransactions).toEqual([])
    })

    it('batches borrower counts and pages with stable ordering for tied timestamps', async () => {
        for (let index = 0; index < 3; index++) {
            const response = await postTestingRequest('/api/borrowers/create', {
                body: {
                    ...borrowerInput,
                    fullName: `__TEST PERFORMANCE ${index}`,
                    idempotencyKey: uuidv7(),
                },
                cookie: ownerCookie,
            })
            expect(response.status).toBe(201)
            performanceBorrowerIds.push(
                (
                    await response.json<
                        TApiResponseOk<{ borrower: { publicId: string } }>
                    >()
                ).data.borrower.publicId,
            )
        }
        await db
            .update(dbSchema.borrower)
            .set({ createdAt: new Date('2099-01-01T00:00:00.000Z') })
            .where(
                and(
                    eq(
                        dbSchema.borrower.organizationId,
                        TEST_PRIMARY_ORGANIZATION_ID,
                    ),
                    inArray(dbSchema.borrower.publicId, performanceBorrowerIds),
                ),
            )
        for (const sortOrder of [
            'asc',
            'desc',
        ] as const) {
            const traced = await traceQueryRequest(
                '/api/borrowers/readMany',
                {
                    filters: { search: '__TEST PERFORMANCE' },
                    limit: 2,
                    offset: 1,
                    sortOrder,
                },
                ownerCookie,
            )
            expect(traced.response.status).toBe(200)
            const page =
                await traced.response.json<
                    TApiResponsePaginatedOk<
                        { publicId: string; fullName: string }[]
                    >
                >()
            expect(page.count).toBe(3)
            const expected =
                sortOrder === 'asc'
                    ? performanceBorrowerIds
                    : [...performanceBorrowerIds].reverse()
            expect(page.data.map((row) => row.publicId)).toEqual(
                expected.slice(1, 3),
            )
            expect(
                page.data.every(
                    (row) =>
                        row.fullName.includes('__TEST PERFORMANCE') &&
                        !('id' in row),
                ),
            ).toBe(true)
            expect(
                traced.statements.filter((query) =>
                    /from "borrower"/i.test(query),
                ),
            ).toHaveLength(2)
        }
    })
})
