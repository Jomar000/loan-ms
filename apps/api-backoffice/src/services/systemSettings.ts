import * as settingsValidator from '@loanms/validator/backoffice/settings'
import { and, eq, sql } from 'drizzle-orm'

import { getActiveOrganizationId } from '../utilities/helpers.js'

export const defaultBorrowerTagPolicy = {
    allowManualOverride: true,
    automaticTaggingEnabled: true,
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
    requireOverrideReason: true,
    showHistoricalWorstTag: true,
    weekly: {
        badPayerMaximumMissedInstallments: 6,
        goodPayerMaximumMissedInstallments: 2,
        scammerMinimumMissedInstallments: 7,
    },
} as const

export const defaultSystemSettings = {
    allowAdvancePayments: true,
    allowPartialPayments: false,
    borrowerTagPolicy: defaultBorrowerTagPolicy,
    defaultLoanProductPublicId: null,
    defaultPaymentFrequency: 'DAILY' as const,
    enabledPaymentFrequencies: [
        'DAILY',
        'WEEKLY',
        'MONTHLY',
    ],
    version: 0,
} satisfies typeof settingsValidator.systemSettingsOutputSchema._output

export type TRuntimeSystemSettings =
    typeof settingsValidator.systemSettingsOutputSchema._output

export function projectBorrowerTagPolicy(
    policy: TRuntimeSystemSettings['borrowerTagPolicy'],
): TRuntimeSystemSettings['borrowerTagPolicy'] {
    return {
        allowManualOverride: policy.allowManualOverride,
        automaticTaggingEnabled: policy.automaticTaggingEnabled,
        daily: policy.daily,
        monthly: policy.monthly,
        requireOverrideReason: policy.requireOverrideReason,
        showHistoricalWorstTag: policy.showHistoricalWorstTag,
        weekly: policy.weekly,
    }
}

export async function readStoredSystemSettings(
    ctx: Parameters<typeof getActiveOrganizationId>[0],
    version?: number,
): Promise<TRuntimeSystemSettings | null> {
    const { loanProduct, systemSettings } = ctx.get('dbSchema')
    const organizationId = getActiveOrganizationId(ctx)
    const [row] = await ctx
        .get('dbClient')
        .select({
            allowAdvancePayments: systemSettings.allowAdvancePayments,
            allowPartialPayments: sql<boolean>`FALSE`.mapWith(Boolean),
            borrowerTagPolicy: systemSettings.borrowerTagPolicy,
            defaultLoanProductPublicId: loanProduct.publicId,
            defaultPaymentFrequency: systemSettings.defaultPaymentFrequency,
            enabledPaymentFrequencies: systemSettings.enabledPaymentFrequencies,
            version: systemSettings.version,
        })
        .from(systemSettings)
        .leftJoin(
            loanProduct,
            and(
                eq(loanProduct.organizationId, systemSettings.organizationId),
                eq(loanProduct.id, systemSettings.defaultLoanProductId),
            ),
        )
        .where(
            and(
                eq(systemSettings.organizationId, organizationId),
                version === undefined
                    ? eq(systemSettings.isCurrent, true)
                    : eq(systemSettings.version, version),
            ),
        )
        .limit(1)

    if (!row) return null
    return {
        ...row,
        borrowerTagPolicy: projectBorrowerTagPolicy(row.borrowerTagPolicy),
    }
}

export async function readRuntimeSystemSettings(
    ctx: Parameters<typeof getActiveOrganizationId>[0],
): Promise<TRuntimeSystemSettings> {
    return (await readStoredSystemSettings(ctx)) ?? defaultSystemSettings
}
