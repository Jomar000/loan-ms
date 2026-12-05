import { z } from 'zod'

import * as base from '../shared/base.js'
import * as field from '../shared/field.js'
import * as refinement from '../shared/refinement.js'

export const paymentFrequencySchema = z.enum([
    'DAILY',
    'WEEKLY',
    'MONTHLY',
])

const missedInstallmentCountSchema = field.vInt({
    fieldName: 'Missed installment threshold',
    max: 3_660,
    min: 0,
})

export const borrowerTagThresholdSchema = z
    .object({
        badPayerMaximumMissedInstallments: missedInstallmentCountSchema,
        goodPayerMaximumMissedInstallments: missedInstallmentCountSchema,
        scammerMinimumMissedInstallments: missedInstallmentCountSchema,
    })
    .strict()
    .check((ctx) => {
        const {
            badPayerMaximumMissedInstallments,
            goodPayerMaximumMissedInstallments,
            scammerMinimumMissedInstallments,
        } = ctx.value
        if (
            goodPayerMaximumMissedInstallments >=
                badPayerMaximumMissedInstallments ||
            badPayerMaximumMissedInstallments >=
                scammerMinimumMissedInstallments
        ) {
            ctx.issues.push({
                code: 'custom',
                input: ctx.value,
                message:
                    'Tag thresholds must satisfy good maximum < bad maximum < scammer minimum.',
                path: ['badPayerMaximumMissedInstallments'],
            })
        }
    })

const borrowerTagPolicyUpdateSchema = z
    .object({
        allowManualOverride: z.boolean(),
        automaticTaggingEnabled: z.boolean(),
        // Older clients may still send retired settings.
        blockNewLoanForScammer: z.boolean().optional(),
        daily: borrowerTagThresholdSchema,
        monthly: borrowerTagThresholdSchema,
        requireBadPayerRenewalApproval: z.boolean().optional(),
        requireOverrideReason: z.boolean(),
        requireScammerRenewalApproval: z.boolean().optional(),
        showHistoricalWorstTag: z.boolean(),
        weekly: borrowerTagThresholdSchema,
    })
    .strict()

export const borrowerTagPolicySchema = borrowerTagPolicyUpdateSchema.omit({
    blockNewLoanForScammer: true,
    requireBadPayerRenewalApproval: true,
    requireScammerRenewalApproval: true,
})

const systemSettingsDataSchema = z
    .object({
        allowAdvancePayments: z.boolean(),
        // Retain the legacy field for existing clients; this product only accepts whole installments.
        allowPartialPayments: z.boolean().transform((): boolean => false),
        borrowerTagPolicy: borrowerTagPolicySchema,
        defaultLoanProductPublicId: z.uuid().nullable(),
        defaultPaymentFrequency: paymentFrequencySchema,
        enabledPaymentFrequencies: z
            .array(paymentFrequencySchema)
            .min(1)
            .check((ctx) => {
                refinement.uniqueArrayValues(ctx, {
                    message: 'Enabled payment frequencies must be unique.',
                    values: ctx.value,
                })
            }),
    })
    .strict()
    .check((ctx) => {
        if (
            !ctx.value.enabledPaymentFrequencies.includes(
                ctx.value.defaultPaymentFrequency,
            )
        ) {
            ctx.issues.push({
                code: 'custom',
                input: ctx.value,
                message:
                    'Default payment frequency must be enabled for future loans.',
                path: ['defaultPaymentFrequency'],
            })
        }
    })

export const systemSettingsOutputSchema = systemSettingsDataSchema.extend({
    version: z.number().int().nonnegative(),
})

export const systemSettingsUpdateInputSchema = systemSettingsDataSchema
    .safeExtend({
        borrowerTagPolicy: borrowerTagPolicyUpdateSchema,
        expectedVersion: z.number().int().nonnegative(),
        idempotencyKey: z.uuidv7(),
        requireRenewalApproval: z.boolean().optional(),
    })
    .strict()

export const systemSettingsUpdateOutputSchema = base.outputSchema(
    systemSettingsOutputSchema,
)

export const systemSettingsCurrentOutputSchema = base.outputSchema(
    systemSettingsOutputSchema,
)
