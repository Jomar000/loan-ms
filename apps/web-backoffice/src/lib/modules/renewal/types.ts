export type RenewalStatus =
    'APPROVED' | 'CANCELLED' | 'PENDING_APPROVAL' | 'RELEASED'

export type PartialCreditHandling =
    'APPLY_TO_SETTLEMENT' | 'CARRY_FORWARD' | 'MANUAL_REVIEW' | 'REFUND'

export type Renewal = {
    approvedAt: string | null
    borrowerPublicId: string
    cashReleaseAmountMinor: number
    newLoanNumber: string | null
    newLoanPublicId: string | null
    partialCreditHandling: PartialCreditHandling
    previousLoanNumber: string
    previousLoanPublicId: string
    previousCompletedInstallmentCount: number
    previousPartialCreditMinor: number
    previousRemainingInstallmentCount: number
    processedAt: string
    publicId: string
    renewalPrincipalMinor: number
    renewalSettlementBalanceMinor: number
    status: RenewalStatus
}

export type RenewalFilters = {
    borrowerPublicId?: string
    previousLoanPublicId?: string
    status?: RenewalStatus
}

export type RenewalListRequest = {
    filters?: RenewalFilters
    limit?: number
    offset?: number
    sortOrder?: 'asc' | 'desc'
}
