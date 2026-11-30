BeforeAll {
    $pilot = '11111111-1111-4111-8111-111111111111'
    $functionUrl = 'https://synthetic.example.invalid'
    $deliveryScript = Join-Path (Split-Path $PSScriptRoot -Parent) 'scripts/Test-NotificationDelivery.ps1'

    function azd {
        $global:LASTEXITCODE = 0
        switch ($args[-1]) {
            AZURE_SUBSCRIPTION_ID { 'synthetic-subscription' }
            AZURE_TENANT_ID { $pilot }
            AZURE_RESOURCE_GROUP { 'synthetic-group' }
            AZURE_FUNCTION_APP_NAME { 'synthetic-function' }
            AZURE_ENV_NAME { 'synthetic-env' }
            PILOT_USER_IDS { $pilot }
            AZURE_FUNCTION_APP_URL { $functionUrl }
            default { throw 'Unexpected azd call' }
        }
    }

    function az {
        $global:LASTEXITCODE = 0
        switch -Regex ($args -join ' ') {
            '^account show ' { $pilot }
            '^functionapp show ' {
                @{
                    tags = @{ 'azd-env-name' = 'synthetic-env'; workload = 'auth-notifications' }
                    defaultHostName = 'synthetic.example.invalid'
                } | ConvertTo-Json -Compress
            }
            '^functionapp keys list ' { 'synthetic-key' }
            default { throw 'Unexpected az call' }
        }
    }
}

Describe 'Synthetic notification delivery preflight' {
    BeforeEach {
        $global:FakeDeliveryHealth = [pscustomobject]@{ status = 'ready'; collectionEnabled = $false }
        Mock Invoke-RestMethod { throw 'Unexpected HTTP request' }
        Mock Invoke-RestMethod { $global:FakeDeliveryHealth } -ParameterFilter { $Uri -eq "$functionUrl/api/health" }
        Mock Invoke-RestMethod {
            [pscustomobject]@{ plannedCount = 1; deliveries = @([pscustomobject]@{ status = 'accepted' }) }
        } -ParameterFilter { $Method -eq 'POST' -and $Uri -eq "$functionUrl/api/test-delivery" }
    }

    AfterEach { Remove-Variable FakeDeliveryHealth -Scope Global }

    It 'blocks a send when legacy health omits the capability' {
        { & $deliveryScript -UserId $pilot -Confirm:$false } | Should -Throw '*No test delivery was requested*'
        Should -Invoke Invoke-RestMethod -Exactly 0 -ParameterFilter { $Method -eq 'POST' }
    }

    It 'blocks a send when health advertises an unsupported capability' {
        $global:FakeDeliveryHealth | Add-Member -NotePropertyName testDeliveryRouteAccounting -NotePropertyValue 'v2'
        { & $deliveryScript -UserId $pilot -Confirm:$false } | Should -Throw '*No test delivery was requested*'
        Should -Invoke Invoke-RestMethod -Exactly 0 -ParameterFilter { $Method -eq 'POST' }
    }

    It 'preserves health-only checks against legacy health' {
        (& $deliveryScript -UserId $pilot -HealthOnly).status | Should -Be 'ready'
        Should -Invoke Invoke-RestMethod -Exactly 0 -ParameterFilter { $Method -eq 'POST' }
    }

    It 'holds delivery while collection is enabled even with the supported capability' {
        $global:FakeDeliveryHealth.collectionEnabled = $true
        $global:FakeDeliveryHealth | Add-Member -NotePropertyName testDeliveryRouteAccounting -NotePropertyValue 'v1'
        { & $deliveryScript -UserId $pilot -Confirm:$false } | Should -Throw '*Pause collection*'
        Should -Invoke Invoke-RestMethod -Exactly 0 -ParameterFilter { $Method -eq 'POST' }
    }

    It 'makes one POST when the capability is supported' {
        $global:FakeDeliveryHealth | Add-Member -NotePropertyName testDeliveryRouteAccounting -NotePropertyValue 'v1'
        (& $deliveryScript -UserId $pilot -Confirm:$false).plannedCount | Should -Be 1
        Should -Invoke Invoke-RestMethod -Exactly 1 -ParameterFilter { $Method -eq 'POST' }
    }

    It 'provides operator guidance after an incomplete response without retrying' {
        $global:FakeDeliveryHealth | Add-Member -NotePropertyName testDeliveryRouteAccounting -NotePropertyValue 'v1'
        Mock Invoke-RestMethod {
            [pscustomobject]@{ plannedCount = 2; deliveries = @([pscustomobject]@{ status = 'accepted' }) }
        } -ParameterFilter { $Method -eq 'POST' }
        { & $deliveryScript -UserId $pilot -Confirm:$false } | Should -Throw '*Delivery route accounting is incomplete*Do not rerun*'
        Should -Invoke Invoke-RestMethod -Exactly 1 -ParameterFilter { $Method -eq 'POST' }
    }

    It 'provides operator guidance after an uncertain POST without retrying' {
        $global:FakeDeliveryHealth | Add-Member -NotePropertyName testDeliveryRouteAccounting -NotePropertyValue 'v1'
        Mock Invoke-RestMethod { throw 'Synthetic transport failure' } -ParameterFilter { $Method -eq 'POST' }
        $warnings = @()
        try {
            & $deliveryScript -UserId $pilot -Confirm:$false -WarningVariable warnings
        }
        catch {
            $_.Exception.Message | Should -Be 'Synthetic transport failure'
        }
        ($warnings -join ' ') | Should -Match 'Do not rerun'
        Should -Invoke Invoke-RestMethod -Exactly 1 -ParameterFilter { $Method -eq 'POST' }
    }
}
