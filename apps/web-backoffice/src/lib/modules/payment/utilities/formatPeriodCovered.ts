import { formatNumericDate } from '$lib/modules/loan/utilities/format'

import type { PaymentAllocation } from '../types'

export function formatPeriodCovered(allocations: PaymentAllocation[]): string {
    if (allocations.length === 0) return 'No installment allocation'

    return allocations
        .toSorted(
            (a, b) =>
                a.dueDate.localeCompare(b.dueDate) ||
                a.installmentNumber - b.installmentNumber,
        )
        .map(
            (allocation) =>
                `${formatNumericDate(allocation.dueDate)} (ins. ${allocation.installmentNumber})`,
        )
        .join(', ')
}
