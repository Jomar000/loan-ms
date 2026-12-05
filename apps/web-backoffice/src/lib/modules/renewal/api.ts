import * as renewalValidator from '@loanms/validator/backoffice/renewal'

import { renewalsClient } from '$lib/clients'
import type { Renewal, RenewalListRequest } from './types'

export async function fetchRenewals(request: RenewalListRequest): Promise<{
    count: number
    data: Renewal[]
    limit: number
    offset: number
}> {
    const input = renewalValidator.renewalReadManyInputSchema.parse(request)
    const responseJson = await (
        await renewalsClient.readMany.$query({ json: input })
    ).json()
    if (!responseJson.success) throw new Error(responseJson.error.message)
    return responseJson
}
