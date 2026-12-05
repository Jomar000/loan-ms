import { dbClient, dbSchema } from '@loanms/database/d1'
import type { TApiResponseError, TApiResponseOk } from '@loanms/types/shared'
import { env } from 'cloudflare:workers'
import { and, eq } from 'drizzle-orm'
import { v7 as uuidv7 } from 'uuid'
import { beforeAll, describe, expect, it } from 'vitest'

import {
    getTestingRequest,
    postTestingRequest,
    seedTestingCookieForOrganization,
    seedTestingCookies,
    TEST_ISOLATED_ORGANIZATION_ID,
    TEST_OWNER_USER_ID,
    TEST_PRIMARY_ORGANIZATION_ID,
} from '../utilities.js'

type TSystemSettings = {
    allowAdvancePayments: boolean
    allowPartialPayments: boolean
    borrowerTagPolicy: {
        daily: { scammerMinimumMissedInstallments: number }
    }
    defaultLoanProductPublicId: string | null
    defaultPaymentFrequency: 'DAILY' | 'MONTHLY' | 'WEEKLY'
    enabledPaymentFrequencies: ('DAILY' | 'MONTHLY' | 'WEEKLY')[]
    version: number
}

let isolatedOwnerCookie: string
let memberCookie: string
let ownerCookie: string

const updateBody = (idempotencyKey: string, expectedVersion = 0) => ({
    allowAdvancePayments: false,
    allowPartialPayments: true,
    borrowerTagPolicy: {
        allowManualOverride: true,
        automaticTaggingEnabled: true,
        daily: {
            badPayerMaximumMissedInstallments: 5,
            goodPayerMaximumMissedInstallments: 1,
            scammerMinimumMissedInstallments: 6,
        },
        monthly: {
            badPayerMaximumMissedInstallments: 6,
            goodPayerMaximumMissedInstallments: 2,
            scammerMinimumMissedInstallments: 7,
        },
        requireOverrideReason: true,
        showHistoricalWorstTag: true,
        weekly: {
            badPayerMaximumMissedInstallments: 6,
            goodPayerMaximumMissedInstallments: 2,
            scammerMinimumMissedInstallments: 7,
        },
    },
    defaultLoanProductPublicId: null,
    defaultPaymentFrequency: 'DAILY' as const,
    enabledPaymentFrequencies: [
        'DAILY',
        'WEEKLY',
    ] as const,
    expectedVersion,
    idempotencyKey,
})

beforeAll(async () => {
    ;[
        ownerCookie,
        memberCookie,
    ] = await seedTestingCookies()
    isolatedOwnerCookie = await seedTestingCookieForOrganization(
        TEST_OWNER_USER_ID,
        TEST_ISOLATED_ORGANIZATION_ID,
        { db: dbClient(env.LOANMSBOFC_D1) },
    )
})

describe('System settings API', () => {
    it('returns safe virtual defaults until an owner saves the first version', async () => {
        const [
            owner,
            member,
        ] = await Promise.all([
            getTestingRequest('/api/settings/current', { cookie: ownerCookie }),
            getTestingRequest('/api/settings/current', {
                cookie: memberCookie,
            }),
        ])
        const ownerJson = await owner.json<TApiResponseOk<TSystemSettings>>()

        expect(owner.status).toBe(200)
        expect(ownerJson.data).toMatchObject({
            allowPartialPayments: false,
            defaultLoanProductPublicId: null,
            defaultPaymentFrequency: 'DAILY',
            version: 0,
        })
        expect(member.status).toBe(403)
    })

    it('saves one audited version, replays safely, and rejects stale or changed retries', async () => {
        const idempotencyKey = uuidv7()
        const body = updateBody(idempotencyKey)
        const first = await postTestingRequest('/api/settings/update', {
            body,
            cookie: ownerCookie,
        })
        const firstJson = await first.json<TApiResponseOk<TSystemSettings>>()
        const replay = await postTestingRequest('/api/settings/update', {
            body,
            cookie: ownerCookie,
        })
        const changedReplay = await postTestingRequest('/api/settings/update', {
            body: {
                ...body,
                allowAdvancePayments: true,
            },
            cookie: ownerCookie,
        })
        const stale = await postTestingRequest('/api/settings/update', {
            body: updateBody(uuidv7()),
            cookie: ownerCookie,
        })
        const persisted = await dbClient(env.LOANMSBOFC_D1)
            .select({
                allowPartialPayments:
                    dbSchema.systemSettings.allowPartialPayments,
                borrowerTagPolicy: dbSchema.systemSettings.borrowerTagPolicy,
                current: dbSchema.systemSettings.isCurrent,
                version: dbSchema.systemSettings.version,
            })
            .from(dbSchema.systemSettings)
            .where(
                and(
                    eq(
                        dbSchema.systemSettings.organizationId,
                        TEST_PRIMARY_ORGANIZATION_ID,
                    ),
                    eq(dbSchema.systemSettings.version, 1),
                ),
            )

        expect(first.status).toBe(200)
        expect(first.headers.get('audit-event-recorded')).toBe('true')
        expect(firstJson.data).toMatchObject({
            allowPartialPayments: false,
            allowAdvancePayments: false,
            borrowerTagPolicy: {
                daily: { scammerMinimumMissedInstallments: 6 },
            },
            enabledPaymentFrequencies: [
                'DAILY',
                'WEEKLY',
            ],
            version: 1,
        })
        expect(replay.status).toBe(200)
        expect(replay.headers.get('audit-event-recorded')).toBeNull()
        expect(changedReplay.status).toBe(409)
        expect(stale.status).toBe(409)
        expect(persisted).toEqual([
            {
                allowPartialPayments: false,
                borrowerTagPolicy: body.borrowerTagPolicy,
                current: true,
                version: 1,
            },
        ])
    })

    it('keeps settings scoped to the active organization', async () => {
        const isolated = await getTestingRequest('/api/settings/current', {
            cookie: isolatedOwnerCookie,
        })
        const isolatedJson =
            await isolated.json<TApiResponseOk<TSystemSettings>>()
        const staleError = await postTestingRequest('/api/settings/update', {
            body: updateBody(uuidv7()),
            cookie: ownerCookie,
        })
        const staleErrorJson = await staleError.json<TApiResponseError>()

        expect(isolated.status).toBe(200)
        expect(isolatedJson.data.version).toBe(0)
        expect(staleError.status).toBe(409)
        expect(staleErrorJson.error.code).toBe('CONFLICT')
    })

    it('hides retired settings from old versions and replays an older client request', async () => {
        const { systemSettings } = dbSchema
        const db = dbClient(env.LOANMSBOFC_D1)
        const body = updateBody(uuidv7(), 1)
        const borrowerTagPolicy = {
            ...body.borrowerTagPolicy,
            blockNewLoanForScammer: true,
            requireBadPayerRenewalApproval: true,
            requireScammerRenewalApproval: true,
        }
        await db.batch([
            db
                .update(systemSettings)
                .set({ isCurrent: false })
                .where(
                    eq(
                        systemSettings.organizationId,
                        TEST_PRIMARY_ORGANIZATION_ID,
                    ),
                ),
            db.insert(systemSettings).values({
                allowAdvancePayments: body.allowAdvancePayments,
                allowPartialPayments: false,
                borrowerTagPolicy,
                createdByUserId: TEST_OWNER_USER_ID,
                defaultPaymentFrequency: body.defaultPaymentFrequency,
                enabledPaymentFrequencies: [...body.enabledPaymentFrequencies],
                idempotencyKey: body.idempotencyKey,
                organizationId: TEST_PRIMARY_ORGANIZATION_ID,
                publicId: uuidv7(),
                requireRenewalApproval: true,
                // Hash of this request under the settings contract that saved version 2.
                requestFingerprint:
                    '39258d68841bc788fa651db90d23604c3d0f3cf0078cb42e865d1d7bf88c6736',
                version: 2,
            }),
        ])

        const current = await getTestingRequest('/api/settings/current', {
            cookie: ownerCookie,
        })
        expect(current.status).toBe(200)
        const currentJson =
            await current.json<TApiResponseOk<TSystemSettings>>()
        expect(currentJson.data.borrowerTagPolicy).toEqual(
            body.borrowerTagPolicy,
        )
        expect(currentJson.data).not.toHaveProperty('requireRenewalApproval')
        expect(currentJson.data.version).toBe(2)

        const next = await postTestingRequest('/api/settings/update', {
            body: {
                ...updateBody(uuidv7(), 2),
                borrowerTagPolicy,
                requireRenewalApproval: true,
            },
            cookie: ownerCookie,
        })
        expect(next.status).toBe(200)
        const nextJson = await next.json<TApiResponseOk<TSystemSettings>>()
        expect(nextJson.data).toEqual({ ...currentJson.data, version: 3 })
        const [stored] = await db
            .select({ borrowerTagPolicy: systemSettings.borrowerTagPolicy })
            .from(systemSettings)
            .where(
                and(
                    eq(
                        systemSettings.organizationId,
                        TEST_PRIMARY_ORGANIZATION_ID,
                    ),
                    eq(systemSettings.version, 3),
                ),
            )
        expect(stored?.borrowerTagPolicy).toEqual(body.borrowerTagPolicy)

        const replay = await postTestingRequest('/api/settings/update', {
            body: { ...body, borrowerTagPolicy, requireRenewalApproval: true },
            cookie: ownerCookie,
        })
        expect(replay.status).toBe(200)
        expect(replay.headers.get('audit-event-recorded')).toBeNull()
        expect(await replay.json()).toEqual(currentJson)
    })
})
