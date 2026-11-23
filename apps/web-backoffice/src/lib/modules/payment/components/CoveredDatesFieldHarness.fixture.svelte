<script lang="ts">
    import type { QueryClient } from '@tanstack/svelte-query'
    import type { ComponentProps } from 'svelte'

    import QueryTestProviders from '$lib/components/testing/QueryTestProviders.fixture.svelte'
    import CoveredDatesField from './CoveredDatesField.svelte'

    ////////////////////
    // 01. Properties //
    ////////////////////

    let {
        client,
        ...props
    }: ComponentProps<typeof CoveredDatesField> & { client?: QueryClient } =
        $props()

    ///////////////
    // 03. State //
    ///////////////

    let value = $state<string[] | undefined>()
</script>

<QueryTestProviders {client}>
    <CoveredDatesField
        {...props}
        bind:value
    />
    <output aria-label="Selected installment dates"
        >{JSON.stringify(value)}</output
    >
</QueryTestProviders>
