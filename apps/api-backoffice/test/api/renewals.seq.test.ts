import { dbClient, dbSchema } from '@loanms/database/d1'
import type {
    TApiResponseError,
    TApiResponseOk,
    TApiResponsePaginatedOk,
} from '@loanms/types/shared'
import { env } from 'cloudflare:workers'
import { and, eq, or } from 'drizzle-orm'
import { v7 as uuidv7 } from 'uuid'
import { beforeAll, describe, expect, it } from 'vitest'

import {
    getTestingRequest,
    postTestingRequest,
    seedTestingCookies,
    TEST_OWNER_USER_ID,
    TEST_PRIMARY_ORGANIZATION_ID,
} from '../utilities.js'
import { seedLegacyPayment } from './legacyPayment.fixture.js'
import { traceQueryRequest } from './queryPerformance.shared.js'

let borrowerPublicId: string
let loanProductPublicId: string
let memberCookie: string
let ownerCookie: string

const formulaProfilePublicId = '019936e2-b837-7000-8000-000000000501'

beforeAll(async () => {
    ;[
        ownerCookie,
        memberCookie,
    ] = await seedTestingCookies()
    const fund = await postTestingRequest('/api/companyFund/setup', {
        body: {
            fundName: '__TEST Renewal Primary Fund',
            idempotencyKey: uuidv7(),
            openingCapitalMinor: 100_000_00,
            transactionDate: '2026-10-01',
        },
        cookie: ownerCookie,
    })
    expect(fund.status).toBe(201)
    const db = dbClient(env.LOANMSBOFC_D1)
    await db.insert(dbSchema.loanFormulaProfile).values({
        allowRenewalPrincipalChange: false,
        effectiveAt: new Date(0),
        finalInstallmentResiduePolicy: 'LAST_INSTALLMENT_ABSORBS_RESIDUE',
        fixedInterestAmountMinor: null,
        installmentCount: 60,
        interestMethod: 'FLAT_PERCENTAGE',
        interestRateBasisPoints: 2_000,
        isActive: true,
        isDefault: false,
        name: '__TEST-Renewal Formula',
        organizationId: TEST_PRIMARY_ORGANIZATION_ID,
        partialCreditPolicy: 'CARRY_FORWARD',
        paymentFrequency: 'DAILY',
        publicId: formulaProfilePublicId,
        renewalSettlementMethod: 'COMPLETED_INSTALLMENT_BALANCE',
        roundingMode: 'HALF_UP',
        termDays: 60,
        timezone: 'Asia/Manila',
        version: 1,
    })
    const borrower = await postTestingRequest('/api/borrowers/create', {
        body: {
            addressLine: '1 __TEST-Renewal Street',
            barangay: '__TEST Barangay',
            birthDate: '1990-01-01',
            cityMunicipality: '__TEST City',
            contactNumber: '+639179876541',
            emergencyContactName: '__TEST Emergency',
            emergencyContactNumber: '+639178765431',
            emergencyContactRelationship: 'SIBLING',
            firstName: '__TEST RENEWAL',
            gender: 'PREFER_NOT_TO_SAY',
            idempotencyKey: uuidv7(),
            lastName: 'BORROWER',
            province: '__TEST Province',
        },
        cookie: ownerCookie,
    })
    expect(borrower.status).toBe(201)
    const borrowerJson =
        await borrower.json<
            TApiResponseOk<{ borrower: { publicId: string } }>
        >()
    borrowerPublicId = borrowerJson.data.borrower.publicId

    const product = await postTestingRequest('/api/loans/product/create', {
        body: {
            formulaProfilePublicId,
            idempotencyKey: uuidv7(),
            maximumPrincipalMinor: 20_000_00,
            minimumPrincipalMinor: 1_000_00,
            name: '__TEST Renewal 60-Day',
        },
        cookie: ownerCookie,
    })
    expect(product.status).toBe(201)
    const productJson =
        await product.json<TApiResponseOk<{ publicId: string }>>()
    loanProductPublicId = productJson.data.publicId
})

function loanInput(principalMinor: number) {
    return {
        borrowerPublicId,
        firstPaymentDate: '2026-10-10',
        loanProductPublicId,
        principalMinor,
        releaseDate: '2026-10-09',
    }
}

async function createAndReleaseLoan(principalMinor: number) {
    const create = await postTestingRequest('/api/loans/create', {
        body: { ...loanInput(principalMinor), idempotencyKey: uuidv7() },
        cookie: ownerCookie,
    })
    expect(create.status).toBe(201)
    const created =
        await create.json<
            TApiResponseOk<{ publicId: string; status: string }>
        >()
    const { publicId } = created.data
    expect(created.data.status).toBe('PENDING_APPROVAL')

    const approve = await postTestingRequest(`/api/loans/${publicId}/approve`, {
        cookie: ownerCookie,
    })
    expect(approve.status).toBe(200)
    const release = await postTestingRequest(`/api/loans/${publicId}/release`, {
        cookie: ownerCookie,
    })
    expect(release.status).toBe(200)
    expect(
        (await release.json<TApiResponseOk<{ status: string }>>()).data.status,
    ).toBe('ACTIVE')
    return publicId
}

async function readStoredLoan(publicId: string) {
    const [loan] = await dbClient(env.LOANMSBOFC_D1)
        .select()
        .from(dbSchema.loan)
        .where(
            and(
                eq(dbSchema.loan.organizationId, TEST_PRIMARY_ORGANIZATION_ID),
                eq(dbSchema.loan.publicId, publicId),
            ),
        )
    return loan!
}

function linkedRenewalInput(
    previousLoanPublicId: string,
    renewalPrincipalMinor: number,
) {
    return {
        firstPaymentDate: '2026-10-20',
        previousLoanPublicId,
        releaseDate: '2026-10-19',
        renewalPrincipalMinor,
    }
}

describe('Loan releases and renewal history', () => {
    it('releases the full new principal and leaves the prior outstanding loan separate', async () => {
        const oldPublicId = await createAndReleaseLoan(700_000)
        await seedLegacyPayment(oldPublicId, 8_000)
        const oldLoan = await readStoredLoan(oldPublicId)
        expect(oldLoan).toMatchObject({
            actualOutstandingBalanceMinor: 832_000,
            partialPaymentCreditMinor: 8_000,
            status: 'ACTIVE',
        })

        const principalMinor = 300_000
        const legacyInput = linkedRenewalInput(oldPublicId, principalMinor)
        const retiredQuote = await postTestingRequest('/api/renewals/quote', {
            body: legacyInput,
            cookie: ownerCookie,
        })
        const retiredCreate = await postTestingRequest('/api/renewals', {
            body: { ...legacyInput, idempotencyKey: uuidv7() },
            cookie: ownerCookie,
        })
        for (const response of [
            retiredQuote,
            retiredCreate,
        ]) {
            expect(response.status).toBe(409)
            expect(response.headers.get('audit-event-recorded')).toBeNull()
            expect(
                (await response.json<TApiResponseError>()).error,
            ).toMatchObject({
                code: 'CONFLICT',
                message: expect.stringContaining('Start a new loan'),
            })
        }

        const quote = await postTestingRequest('/api/loans/quote', {
            body: loanInput(principalMinor),
            cookie: ownerCookie,
        })
        expect(quote.status).toBe(200)
        expect(
            (await quote.json<TApiResponseOk<{ principalMinor: number }>>())
                .data.principalMinor,
        ).toBe(principalMinor)

        const newPublicId = await createAndReleaseLoan(principalMinor)
        const newLoan = await readStoredLoan(newPublicId)
        expect(newLoan).toMatchObject({
            actualOutstandingBalanceMinor: 360_000,
            borrowerId: oldLoan.borrowerId,
            partialPaymentCreditMinor: 0,
            principalAmountMinor: principalMinor,
            status: 'ACTIVE',
            totalAmountPaidMinor: 0,
        })
        expect(newLoan.id).not.toBe(oldLoan.id)
        expect(await readStoredLoan(oldPublicId)).toEqual(oldLoan)

        const db = dbClient(env.LOANMSBOFC_D1)
        const { capitalTransaction, cashTransaction, loanRenewal } = dbSchema
        const [
            cash,
            capital,
            linkedRenewals,
        ] = await db.batch([
            db
                .select({
                    amountMinor: cashTransaction.amountMinor,
                    direction: cashTransaction.direction,
                    loanRenewalId: cashTransaction.loanRenewalId,
                    transactionType: cashTransaction.transactionType,
                })
                .from(cashTransaction)
                .where(eq(cashTransaction.loanId, newLoan.id)),
            db
                .select({
                    amountMinor: capitalTransaction.amountMinor,
                    direction: capitalTransaction.direction,
                    loanRenewalId: capitalTransaction.loanRenewalId,
                    transactionType: capitalTransaction.transactionType,
                })
                .from(capitalTransaction)
                .where(eq(capitalTransaction.loanId, newLoan.id)),
            db
                .select({ publicId: loanRenewal.publicId })
                .from(loanRenewal)
                .where(
                    or(
                        eq(loanRenewal.oldLoanId, oldLoan.id),
                        eq(loanRenewal.newLoanId, newLoan.id),
                    ),
                ),
        ])
        expect(cash).toEqual([
            {
                amountMinor: principalMinor,
                direction: 'CASH_OUT',
                loanRenewalId: null,
                transactionType: 'LOAN_RELEASE',
            },
        ])
        expect(capital).toEqual([
            {
                amountMinor: principalMinor,
                direction: 'OUT',
                loanRenewalId: null,
                transactionType: 'LOAN_PRINCIPAL_RELEASE',
            },
        ])
        expect(linkedRenewals).toEqual([])
    })

    it('reads and replays a completed historical renewal', async () => {
        const oldPublicId = await createAndReleaseLoan(700_000)
        const newPublicId = await createAndReleaseLoan(700_000)
        const oldLoan = await readStoredLoan(oldPublicId)
        const newLoan = await readStoredLoan(newPublicId)
        const db = dbClient(env.LOANMSBOFC_D1)
        const { loan, loanRenewal } = dbSchema
        const idempotencyKey = uuidv7()
        const publicId = uuidv7()
        const completedAt = new Date('2026-10-19T00:00:00.000Z')
        await db.batch([
            db
                .update(loan)
                .set({ status: 'RENEWED' })
                .where(eq(loan.id, oldLoan.id)),
            db.insert(loanRenewal).values({
                approvedAt: completedAt,
                approvedByUserId: TEST_OWNER_USER_ID,
                borrowerId: oldLoan.borrowerId,
                cashReleaseAmountMinor: 252_000,
                idempotencyKey,
                newLoanId: newLoan.id,
                oldLoanId: oldLoan.id,
                organizationId: TEST_PRIMARY_ORGANIZATION_ID,
                partialCreditCarriedForwardMinor: 8_000,
                partialCreditHandling: 'CARRY_FORWARD',
                previousCompletedInstallmentCount: 28,
                previousLoanNumber: oldLoan.loanNumber,
                previousPartialCreditMinor: 8_000,
                previousPrincipalAmountMinor: 700_000,
                previousRemainingInstallmentCount: 32,
                processedAt: completedAt,
                processedByUserId: TEST_OWNER_USER_ID,
                publicId,
                releasedAt: completedAt,
                releasedByUserId: TEST_OWNER_USER_ID,
                renewalPrincipalAmountMinor: 700_000,
                renewalSettlementBalanceMinor: 448_000,
                renewalSettlementMethod: 'COMPLETED_INSTALLMENT_BALANCE',
                status: 'RELEASED',
            }),
        ])

        const history = {
            cashReleaseAmountMinor: 252_000,
            newLoanPublicId: newPublicId,
            previousLoanPublicId: oldPublicId,
            publicId,
            status: 'RELEASED',
        }
        const detail = await getTestingRequest(
            `/api/renewals/read/${publicId}`,
            {
                cookie: ownerCookie,
            },
        )
        expect(detail.status).toBe(200)
        expect(
            (await detail.json<TApiResponseOk<typeof history>>()).data,
        ).toMatchObject(history)
        const list = await traceQueryRequest(
            '/api/renewals/readMany',
            { filters: { previousLoanPublicId: oldPublicId } },
            ownerCookie,
        )
        expect(list.response.status).toBe(200)
        expect(
            list.statements.filter((query) =>
                /from "loan_renewal"/i.test(query),
            ),
        ).toHaveLength(2)
        const listJson =
            await list.response.json<
                TApiResponsePaginatedOk<(typeof history)[]>
            >()
        expect(listJson.data).toEqual([expect.objectContaining(history)])

        const body = {
            ...linkedRenewalInput(oldPublicId, 700_000),
            idempotencyKey,
        }
        const replay = await postTestingRequest('/api/renewals', {
            body,
            cookie: ownerCookie,
        })
        expect(replay.status).toBe(200)
        expect(replay.headers.get('audit-event-recorded')).toBeNull()
        expect(
            (await replay.json<TApiResponseOk<typeof history>>()).data,
        ).toMatchObject(history)

        const deniedReplay = await postTestingRequest('/api/renewals', {
            body,
            cookie: memberCookie,
        })
        expect(deniedReplay.status).toBe(403)
    })
})
