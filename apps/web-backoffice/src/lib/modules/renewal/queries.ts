import { createQuery } from '@tanstack/svelte-query'

import { createTenantKey } from '$lib/states/session/tenant'
import { REVALIDATE_ON_ACTIVATION_QUERY_OPTIONS } from '$lib/utilities/realtimeQuery'
import { fetchRenewals } from './api'
import type { RenewalListRequest } from './types'

export function createRenewalListQuery(
    scope: { readonly organizationSlug: string },
    options: { readonly request: RenewalListRequest },
) {
    return createQuery(() => ({
        ...REVALIDATE_ON_ACTIVATION_QUERY_OPTIONS,
        enabled: Boolean(scope.organizationSlug),
        queryKey: createTenantKey(
            scope.organizationSlug,
            'renewal',
            'readMany',
            options.request,
        ),
        queryFn: () => fetchRenewals(options.request),
    }))
}
