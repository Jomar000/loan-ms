<script lang="ts">
    import LoanOriginationPage from '$lib/modules/loan/components/LoanOriginationPage.svelte'
    import { createLoanDetailQuery } from '$lib/modules/loan/queries'
    import { useSessionContext } from '$lib/states/session'

    ////////////////////
    // 01. Properties //
    ////////////////////
    let {
        previousLoanPublicId = '',
        role,
    }: {
        previousLoanPublicId?: string
        role: 'admin' | 'owner'
    } = $props()
    ///////////////////
    // 02. Constants //
    ///////////////////
    const session = useSessionContext()
    /////////////////
    // 04. Derived //
    /////////////////
    const previousLoanId = $derived(previousLoanPublicId.trim())
    /////////////////
    // 05. Queries //
    /////////////////
    const loanQuery = createLoanDetailQuery(
        {
            get organizationSlug() {
                return session.data.organizationSlug
            },
        },
        {
            get publicId() {
                return previousLoanId
            },
        },
    )
</script>

{#if previousLoanId && loanQuery.isPending}
    <p
        class="p-3 text-sm text-muted-foreground"
        role="status"
    >
        Loading borrower…
    </p>
{:else}
    <LoanOriginationPage
        borrowerPublicId={loanQuery.data?.borrowerPublicId ?? ''}
        {role}
    />
{/if}
