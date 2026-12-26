#Requires -Version 7.6
[CmdletBinding(SupportsShouldProcess)]
param(
    [Parameter(Mandatory)][guid] $UserId,
    [switch] $HealthOnly,
    [ValidateSet('email', 'teams')][string] $Channel,
    [guid] $AdminUserId,
    [string] $ReceiptPath
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$adminProof = $PSBoundParameters.ContainsKey('AdminUserId') -or $PSBoundParameters.ContainsKey('ReceiptPath')
if ($adminProof) {
    if (-not $AdminUserId -or $AdminUserId -eq [guid]::Empty -or -not $ReceiptPath -or -not $Channel -or $HealthOnly) {
        throw 'Admin proof requires AdminUserId, Channel and ReceiptPath together without HealthOnly.'
    }
    $Channel = $Channel.ToLowerInvariant()
    . (Join-Path $PSScriptRoot 'AdminProof.ps1')
}
function Get-EnvironmentValue([string] $Name) {
    $value = (& azd env get-value $Name 2>$null | Out-String).Trim()
    if ($LASTEXITCODE -ne 0 -or -not $value) { throw "$Name is required from the azd environment." }
    return $value
}
$subscriptionId = Get-EnvironmentValue 'AZURE_SUBSCRIPTION_ID'
$tenantId = Get-EnvironmentValue 'AZURE_TENANT_ID'
$resourceGroup = Get-EnvironmentValue 'AZURE_RESOURCE_GROUP'
$functionName = Get-EnvironmentValue 'AZURE_FUNCTION_APP_NAME'
$environmentName = Get-EnvironmentValue 'AZURE_ENV_NAME'
$pilotIds = (Get-EnvironmentValue 'PILOT_USER_IDS') -split ',' | ForEach-Object { $_.Trim() }
if ($pilotIds -notcontains $UserId.Guid) { throw 'UserId must be explicitly configured in PILOT_USER_IDS.' }
if ($adminProof) {
    $adminIds = (Get-EnvironmentValue 'ADMIN_USER_IDS') -split ',' | ForEach-Object { $_.Trim() }
    $channels = (Get-EnvironmentValue 'ADMIN_CHANNELS') -split ',' | ForEach-Object { $_.Trim() }
    $userChannels = (Get-EnvironmentValue 'USER_CHANNELS') -split ',' | ForEach-Object { $_.Trim() }
    if ($adminIds -notcontains $AdminUserId.Guid -or $channels -notcontains $Channel -or
        ($UserId -eq $AdminUserId -and $userChannels -contains $Channel)) {
        throw 'Admin proof requires one unambiguous configured admin route.'
    }
}
$accountTenant = (& az account show --subscription $subscriptionId --query tenantId -o tsv | Out-String).Trim()
if ($LASTEXITCODE -ne 0 -or $accountTenant -ne $tenantId) { throw 'Azure tenant does not match the selected environment.' }
$function = & az functionapp show --subscription $subscriptionId --resource-group $resourceGroup --name $functionName --output json | ConvertFrom-Json
if ($LASTEXITCODE -ne 0 -or $function.tags.'azd-env-name' -ne $environmentName -or $function.tags.workload -ne 'auth-notifications') { throw 'Function does not belong to this notification environment.' }
$hostProperty = $function.PSObject.Properties['defaultHostName']
$liveHost = if ($hostProperty) { [string]$hostProperty.Value } else { [string]$function.properties.defaultHostName }
$functionUrl = "https://$liveHost"
if ($functionUrl -ne (Get-EnvironmentValue 'AZURE_FUNCTION_APP_URL')) { throw 'Function URL does not match the live Azure resource.' }
if ($adminProof) {
    if (-not $PSCmdlet.ShouldProcess("configured admin $Channel route", 'Send one synthetic proof')) { return }
} elseif (-not $HealthOnly -and -not $PSCmdlet.ShouldProcess($UserId.Guid, 'Send synthetic notifications through the configured pilot and administrator routes')) { return }
$functionKey = (& az functionapp keys list --subscription $subscriptionId --resource-group $resourceGroup --name $functionName --query functionKeys.default -o tsv | Out-String).Trim()
if ($LASTEXITCODE -ne 0 -or -not $functionKey) { throw 'Function key could not be obtained.' }
try {
    $headers = @{ 'x-functions-key' = $functionKey }
    $health = Invoke-RestMethod -Uri "$functionUrl/api/health" -Headers $headers
    if ($health.status -ne 'ready') { throw 'Function is not ready.' }
    if ($HealthOnly) { $health; return }
    if ($health.collectionEnabled) { throw 'Pause collection before running a synthetic delivery test.' }
    $capability = $health.PSObject.Properties['testDeliveryRouteAccounting']
    if (-not $capability -or $capability.Value -isnot [string] -or $capability.Value -cne 'v1') {
        throw 'The Function does not advertise supported pilot route accounting. No test delivery was requested.'
    }
    if ($adminProof) {
        $proofCapability = $health.PSObject.Properties['adminProof']
        if (-not $proofCapability -or $proofCapability.Value -isnot [string] -or $proofCapability.Value -cne 'v1' -or
            $health.status -isnot [string] -or $health.status -cne 'ready' -or $health.collectionEnabled -isnot [bool]) {
            throw 'The Function does not advertise a paused admin proof v1. No proof requested.'
        }
        $route = @{
            pilotId = $UserId.Guid
            tenantId = $tenantId.ToLowerInvariant()
            audience = 'admin'
            channel = $Channel
            recipientId = $AdminUserId.Guid
        }
        Invoke-AdminProof $functionUrl $headers $route $ReceiptPath
        return
    }
    $reviewGuidance = 'Review the synthetic delivery records and provider evidence before considering another test. Do not rerun based on this result.'
    $deliveryHttpStatus = $null
    $requestBody = @{ userId = $UserId.Guid }
    if ($Channel) { $requestBody.channel = $Channel }
    try {
        $result = Invoke-RestMethod -Method POST -Uri "$functionUrl/api/test-delivery" -Headers $headers -ContentType 'application/json' -Body ($requestBody | ConvertTo-Json) -TimeoutSec 90 -MaximumRetryCount 0 -MaximumRedirection 0 -SkipHttpErrorCheck -StatusCodeVariable deliveryHttpStatus
    }
    catch {
        Write-Warning $reviewGuidance
        throw
    }
    $id = if ($null -ne $result) { $result.PSObject.Properties['registrationId'] }
    $registrationId = if ($id -and $id.Value -is [string] -and $id.Value -cmatch '\A[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\z') {
        $id.Value
    }
    if ($null -ne $result -and $result.PSObject.Properties['code']) {
        if ($registrationId) { Write-Warning "Synthetic registration $registrationId requires review." }
        throw $reviewGuidance
    }
    if ($deliveryHttpStatus -and $deliveryHttpStatus -ne 200) { throw $reviewGuidance }
    $plannedCount = if ($null -ne $result) { $result.PSObject.Properties['plannedCount'] }
    $deliveries = if ($null -ne $result) { $result.PSObject.Properties['deliveries'] }
    if (-not $plannedCount -or ($plannedCount.Value -isnot [int] -and $plannedCount.Value -isnot [long]) -or
        $plannedCount.Value -le 0 -or -not $deliveries -or $deliveries.Value -isnot [array] -or
        $deliveries.Value.Count -ne $plannedCount.Value) {
        throw "Delivery route accounting is incomplete. $reviewGuidance"
    }
    $counts = @{ accepted = 0; review = 0; suppressed = 0 }
    foreach ($delivery in $deliveries.Value) {
        $status = if ($null -ne $delivery) { $delivery.PSObject.Properties['status'] }
        if (-not $status -or $status.Value -isnot [string] -or $status.Value -cnotin $counts.Keys) {
            throw "Delivery route accounting is incomplete. $reviewGuidance"
        }
        $counts[$status.Value]++
    }
    if ($counts.accepted -ne $plannedCount.Value) {
        if ($registrationId) {
            Write-Warning "Synthetic registration $registrationId requires review. Route counts planned=$($plannedCount.Value), accepted=$($counts.accepted), review=$($counts.review), suppressed=$($counts.suppressed)."
        }
        throw "Delivery routes not accepted. $reviewGuidance"
    }
    $result
    Write-Host 'All selected routes were accepted by their provider. Confirm recipient receipt separately.'
}
finally {
    $functionKey = $null
    $headers = $null
}
