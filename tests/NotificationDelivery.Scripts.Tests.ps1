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
            ADMIN_USER_IDS { '22222222-2222-4222-8222-222222222222' }
            ADMIN_CHANNELS { 'email,teams' }
            USER_CHANNELS { 'email,teams' }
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

    It 'reports a redacted HTTP 200 review summary before failing once (<label>)' -ForEach @(
        @{ label = 'single review'; statuses = @('review'); counts = 'planned=1, accepted=0, review=1, suppressed=0' }
        @{ label = 'mixed routes'; statuses = @('accepted','review','suppressed'); counts = 'planned=3, accepted=1, review=1, suppressed=1' }
    ) {
        $global:FakeDeliveryHealth | Add-Member -NotePropertyName testDeliveryRouteAccounting -NotePropertyValue 'v1'
        $id = '44444444-4444-4444-8444-444444444444'
        Mock Invoke-RestMethod {
            [pscustomobject]@{
                registrationId = $id
                plannedCount = [long]$statuses.Count
                deliveries = @($statuses | ForEach-Object {
                    [pscustomobject]@{ status = $_; key = "private-route:email:$pilot"; code = 'private-provider-code' }
                })
                contract = @{ envelope = @{ environment = 'private-environment' }; deliveries = @('private-content') }
            }
        } -ParameterFilter { $Method -eq 'POST' }

        $diagnostics = [Collections.Generic.List[object]]::new()
        $failure = $null
        try {
            & $deliveryScript -UserId $pilot -Channel email -Confirm:$false *>&1 |
                ForEach-Object { $diagnostics.Add($_) }
        } catch { $failure = $_.Exception.Message }

        $failure | Should -Match 'Delivery routes not accepted.*Do not rerun'
        $diagnostics.Count | Should -Be 1
        $diagnostics[0] | Should -BeOfType ([System.Management.Automation.WarningRecord])
        $diagnostics[0].Message | Should -BeExactly "Synthetic registration $id requires review. Route counts $counts."
        "$failure $($diagnostics[0])" | Should -Not -Match "$pilot|private-|synthetic-key|synthetic-env"
        Should -Invoke Invoke-RestMethod -Exactly 1 -ParameterFilter { $Method -eq 'POST' }
        Should -Invoke Invoke-RestMethod -Exactly 1 -ParameterFilter {
            $Method -eq 'POST' -and $Uri -eq "$functionUrl/api/test-delivery" -and
            $MaximumRetryCount -eq 0 -and $MaximumRedirection -eq 0
        }
    }

    It 'withholds <label> registration evidence on a complete review without retrying' -ForEach @(
        @{ label = 'array'; value = @('44444444-4444-4444-8444-444444444444') }
        @{ label = 'injected text'; value = "44444444-4444-4444-8444-444444444444`nprivate-detail" }
        @{ label = 'wrong UUID version'; value = '44444444-4444-1444-8444-444444444444' }
        @{ label = 'missing'; value = $null }
    ) {
        $global:FakeDeliveryHealth | Add-Member -NotePropertyName testDeliveryRouteAccounting -NotePropertyValue 'v1'
        Mock Invoke-RestMethod {
            $response = [pscustomobject]@{plannedCount=1; deliveries=@([pscustomobject]@{status='review'; code='private-code'})}
            if ($null -ne $value) { $response | Add-Member -NotePropertyName registrationId -NotePropertyValue $value }
            $response
        } -ParameterFilter { $Method -eq 'POST' }
        $log = $(try { & $deliveryScript -UserId $pilot -Confirm:$false *>&1 } catch { $_.Exception.Message }) | Out-String
        $log | Should -Match 'Delivery routes not accepted.*Do not rerun'
        $log | Should -Not -Match '44444444|private-'
        Should -Invoke Invoke-RestMethod -Exactly 1 -ParameterFilter { $Method -eq 'POST' }
    }

    It 'does not emit a summary for <label> accounting' -ForEach @(
        @{ label = 'non-numeric'; planned = '1'; outcome = 'review' }
        @{ label = 'unknown status'; planned = 1; outcome = 'private-status' }
        @{ label = 'array status'; planned = 1; outcome = @('review') }
    ) {
        $global:FakeDeliveryHealth | Add-Member -NotePropertyName testDeliveryRouteAccounting -NotePropertyValue 'v1'
        Mock Invoke-RestMethod {
            [pscustomobject]@{
                registrationId = '44444444-4444-4444-8444-444444444444'
                plannedCount = $planned
                deliveries = @([pscustomobject]@{ status = $outcome })
            }
        } -ParameterFilter { $Method -eq 'POST' }
        $log = $(try { & $deliveryScript -UserId $pilot -Confirm:$false *>&1 } catch { $_.Exception.Message }) | Out-String
        $log | Should -Match 'accounting is incomplete.*Do not rerun'
        $log | Should -Not -Match '44444444|private-|Route counts'
        Should -Invoke Invoke-RestMethod -Exactly 1 -ParameterFilter { $Method -eq 'POST' }
    }

    It 'reports a failed history write without emitting raw response fields or retrying' {
        $global:FakeDeliveryHealth | Add-Member -NotePropertyName testDeliveryRouteAccounting -NotePropertyValue 'v1'
        Mock Invoke-RestMethod {
            [pscustomobject]@{code='TestDeliveryReviewRequired'; registrationId='55555555-5555-4555-8555-555555555555'; plannedCount=2; observedCount=0; attemptedCount=1; acceptedCount=1; detail='private-history-error'}
        } -ParameterFilter { $Method -eq 'POST' }
        $log = $(try { & $deliveryScript -UserId $pilot -Confirm:$false *>&1 } catch { $_.Exception.Message }) | Out-String
        $log | Should -Match '55555555-5555-4555-8555-555555555555'
        $log | Should -Match 'Do not rerun'
        $log | Should -Not -Match 'private-history-error'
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
Describe 'One configured administrator proof' {
    BeforeEach {
        $global:AdminProofMode = 'accepted'
        $admin = '22222222-2222-4222-8222-222222222222'
        $marker = 'AUTH-TEST-44444444-4444-4444-8444-444444444444'
        $dir = Join-Path $TestDrive ([guid]::NewGuid().Guid)
        $null = [IO.Directory]::CreateDirectory($dir)
        if (-not $IsWindows) { [IO.File]::SetUnixFileMode($dir, 'UserRead,UserWrite,UserExecute') }
        $path = Join-Path $dir 'proof.json'
        $proof = @{UserId=$pilot; Channel='teams'; AdminUserId=$admin; ReceiptPath=$path; Confirm=$false }
        Mock Invoke-RestMethod {
            $health = [pscustomobject]@{status='ready'; collectionEnabled=$false; testDeliveryRouteAccounting='v1'}
            if ($global:AdminProofMode -ne 'old') { $health | Add-Member -NotePropertyName adminProof -NotePropertyValue 'v1' }
            $health
        }
        Mock Invoke-WebRequest {
            if ($Method -ne 'POST' -or $Uri -ne "$functionUrl/api/test-delivery/admin-proof-v1" -or
                $MaximumRedirection -ne 0 -or $MaximumRetryCount -ne 0 -or -not $SkipHttpErrorCheck) { throw 'Incorrect proof transport.' }
            $sent = $Body | ConvertFrom-Json -AsHashtable
            if ($sent.Count -ne 6 -or $sent.pilotId -ne $pilot -or $sent.recipientId -ne $admin -or
                $sent.tenantId -ne $pilot -or $sent.audience -cne 'admin' -or $sent.channel -cne 'teams') { throw 'Unexpected route.' }
            $result = [ordered]@{
                code='AdminProofAccepted'; registrationId="admin-proof-$($sent.requestId)"; audience='admin'; channel='teams'
                providerAcceptance='accepted'; marker=$marker; reviewRequired=$false; recipientReceipt='unverified'
                plannedCount=1; attemptedCount=1; observedCount=1
            }
            $status = 200
            switch ($global:AdminProofMode) {
                lost { throw 'private-provider-error' }
                history { $status=409; $result.code='TestDeliveryReviewRequired'; $result.reviewRequired=$true; $result.observedCount=0 }
                provider { $status=409; $result.code='TestDeliveryReviewRequired'; $result.reviewRequired=$true; $result.providerAcceptance='unknown' }
                extra { $result['providerText']='private-provider-error' }
                mismatched { $result.registrationId='admin-proof-44444444-4444-4444-8444-444444444444' }
                wrongRoute { $result.channel='email' }
                array { $result.observedCount=@(1) }
                string { $result.attemptedCount='1' }
                boolean { $result.audience=$true }
                forged { $result.marker='private-provider-error' }
                contradiction { $result.reviewRequired=$true }
                wrongStatus { $status=409 }
                witnessed { $result.recipientReceipt='confirmed' }
            }
            $content = $result | ConvertTo-Json -Compress
            if ($global:AdminProofMode -eq 'duplicate') { $content = '{"m\u0061rker":"private-provider-error",' + $content.Substring(1) }
            [pscustomobject]@{StatusCode=$status;Content=$content}
        }
    }
    AfterEach { Remove-Variable AdminProofMode -Scope Global }

    It 'creates a private minimal receipt before one versioned attempt' {
        $output = & $deliveryScript @proof *>&1 | Out-String
        $output | Should -Not -Match "$marker|$pilot|$admin|synthetic-env|synthetic-key"
        $output | Should -Match 'accepted'
        $saved = Get-Content -LiteralPath $path -Raw | ConvertFrom-Json -AsHashtable
        $saved.Count | Should -Be 8
        $saved.marker | Should -BeExactly $marker
        $saved.recipientReceipt | Should -BeExactly 'unverified'
        $saved.historyConfirmed | Should -BeTrue
        $saved.reviewRequired | Should -BeFalse
        $saved.registrationId | Should -Match '^admin-proof-'
        (Get-Content -LiteralPath $path -Raw) | Should -Not -Match "$admin|$pilot|synthetic-env|synthetic-key"
        if ($IsWindows) {
            $acl = Get-Acl -LiteralPath $path
            $acl.AreAccessRulesProtected | Should -BeTrue
            $rules = $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])
            $rules.Count | Should -Be 1
            $rules[0].IdentityReference.Value | Should -Be ([Security.Principal.WindowsIdentity]::GetCurrent().User.Value)
        } else { [int][IO.File]::GetUnixFileMode($path) | Should -Be 384 }
        Should -Invoke Invoke-WebRequest -Exactly 1
        Should -Invoke Invoke-RestMethod -Exactly 0 -ParameterFilter { $Method -eq 'POST' }
    }
    It 'retains correlation privately for <_> uncertainty and never reports success' -ForEach @('history','provider') {
        $global:AdminProofMode = $_
        { & $deliveryScript @proof } | Should -Throw '*requires review*Do not rerun*'
        $saved = Get-Content -LiteralPath $path -Raw | ConvertFrom-Json
        $saved.marker | Should -BeExactly $marker
        $saved.reviewRequired | Should -BeTrue
        $saved.recipientReceipt | Should -BeExactly 'unverified'
        $saved.historyConfirmed | Should -Be ($global:AdminProofMode -eq 'provider')
        $saved.providerAcceptance | Should -Be $(if ($global:AdminProofMode -eq 'history') {'accepted'} else {'unknown'})
        Should -Invoke Invoke-WebRequest -Exactly 1
    }
    It 'rejects <_> evidence and keeps only the private pre-attempt record' -ForEach @('lost','mismatched','extra','wrongRoute','array','string','boolean','forged','contradiction','wrongStatus','witnessed','duplicate') {
        $global:AdminProofMode = $_
        $output = try { & $deliveryScript @proof *>&1 } catch { $_.Exception.Message }
        $output | Should -Match 'unconfirmed.*Do not rerun'
        $output | Should -Not -Match "$marker|$admin|$pilot|private-provider-error"
        $raw = Get-Content -LiteralPath $path -Raw
        $raw | Should -Not -Match 'marker|private-provider-error'
        ($raw | ConvertFrom-Json).reviewRequired | Should -BeTrue
        Should -Invoke Invoke-WebRequest -Exactly 1
    }
    It 'rejects old endpoints, missing selection, unknown admins and WhatIf before any proof' {
        $global:AdminProofMode = 'old'
        { & $deliveryScript @proof } | Should -Throw '*No proof requested*'
        $global:AdminProofMode = 'accepted'
        & $deliveryScript @proof -WhatIf
        { & $deliveryScript -UserId $pilot -AdminUserId $admin -Channel teams } | Should -Throw '*requires*'
        { & $deliveryScript -UserId $pilot -ReceiptPath $path -Channel teams } | Should -Throw '*requires*'
        { & $deliveryScript -UserId $pilot -ReceiptPath $path -AdminUserId $admin } | Should -Throw '*requires*'
        $proof.AdminUserId = [guid]::NewGuid()
        { & $deliveryScript @proof } | Should -Throw '*unambiguous*'
        Should -Invoke Invoke-WebRequest -Exactly 0
        Should -Invoke Invoke-RestMethod -Exactly 0 -ParameterFilter { $Method -eq 'POST' }
        Test-Path $path | Should -BeFalse
    }
    It 'never overwrites, follows a link or accepts an unsafe output path' {
        [IO.File]::WriteAllText($path,'original')
        { & $deliveryScript @proof } | Should -Throw '*No proof requested*'
        [IO.File]::ReadAllText($path) | Should -BeExactly 'original'
        $proof.ReceiptPath='relative.json'
        { & $deliveryScript @proof } | Should -Throw '*No proof requested*'
        if (-not $IsWindows) {
            $link = "$dir-link"
            $null = [IO.Directory]::CreateSymbolicLink($link,$dir)
            $proof.ReceiptPath = Join-Path $link 'new.json'
            { & $deliveryScript @proof } | Should -Throw '*No proof requested*'
            [IO.File]::SetUnixFileMode($dir, 'UserRead,UserWrite,UserExecute,OtherRead')
            $proof.ReceiptPath = Join-Path $dir 'other.json'
            { & $deliveryScript @proof } | Should -Throw '*No proof requested*'
        }
        Should -Invoke Invoke-WebRequest -Exactly 0
    }
}
