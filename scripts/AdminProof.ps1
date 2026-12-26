#Requires -Version 7.6
# Sourced only for an explicit admin proof. Never return the response body.
function Open-AdminProofReceipt([string] $Path) {
    if (-not [IO.Path]::IsPathFullyQualified($Path) -or $Path -notmatch '\.json\z' -or
        $Path -match '(^[\\/]{2}|(^|[\\/])\.\.([\\/]|$))') { throw 'Unsafe receipt path.' }
    $file = [IO.FileInfo]::new($Path)
    if ($file.Name.Contains(':') -or -not $file.Directory.Exists) { throw 'Unsafe receipt path.' }
    for ($dir = $file.Directory; $null -ne $dir; $dir = $dir.Parent) {
        if ((Test-Path -LiteralPath ([IO.Path]::Combine($dir.FullName, '.git'))) -or
            ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Unsafe receipt directory.' }
    }
    if ($IsWindows) {
        $owner = [Security.Principal.WindowsIdentity]::GetCurrent().User
        $acl = [Security.AccessControl.FileSecurity]::new()
        $acl.SetOwner($owner)
        $acl.SetAccessRuleProtection($true, $false)
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($owner, 'FullControl', 'Allow'))
        return [IO.FileSystemAclExtensions]::Create($file, 'CreateNew', 'FullControl', 'None', 4096, 'None', $acl)
    }
    if ([IO.File]::GetUnixFileMode($file.DirectoryName) -band 0x3f) { throw 'Use a private directory.' }
    $options = [IO.FileStreamOptions]::new()
    $options.Mode = 'CreateNew'
    $options.Access = 'Write'
    $options.Share = 'None'
    $options.UnixCreateMode = 'UserRead, UserWrite'
    $stream = [IO.File]::Open($file.FullName, $options)
    try {
        if ([int][IO.File]::GetUnixFileMode($file.FullName) -ne 384) { throw 'Receipt privacy check failed.' }
        return $stream
    } catch {
        $stream.Dispose()
        throw
    }
}

function Write-AdminProofReceipt([IO.FileStream] $Stream, [hashtable] $Receipt) {
    $bytes = [Text.Encoding]::UTF8.GetBytes(($Receipt | ConvertTo-Json -Compress))
    $Stream.Position = 0
    $Stream.Write($bytes)
    $Stream.SetLength($bytes.Length)
    $Stream.Flush($true)
}

function Read-AdminProofResult([string] $Content, [int] $Status, [string] $RegistrationId, [string] $Channel) {
    if ($Status -notin 200,409 -or $Content.Length -gt 2048) { throw 'Unconfirmed proof.' }
    $document = [Text.Json.JsonDocument]::Parse($Content, [Text.Json.JsonDocumentOptions]@{ MaxDepth = 2 })
    try {
        $fields = [Collections.Generic.Dictionary[string,object]]::new([StringComparer]::Ordinal)
        foreach ($entry in $document.RootElement.EnumerateObject()) {
            # Reject duplicates (even escaped names) and preserve exact JSON types.
            $value = switch ($entry.Value.ValueKind.ToString()) {
                String { $entry.Value.GetString() }
                Number { $entry.Value.GetInt32() }
                True { $true }
                False { $false }
                default { throw 'Malformed proof.' }
            }
            $fields.Add($entry.Name, $value)
        }
        foreach ($name in 'registrationId','audience','channel','recipientReceipt','marker','providerAcceptance','code') {
            if ($fields[$name] -isnot [string]) { throw 'Malformed proof.' }
        }
        if ($fields.Count -ne 11 -or
            $fields['registrationId'] -cne $RegistrationId -or $fields['audience'] -cne 'admin' -or
            $fields['channel'] -cne $Channel -or $fields['recipientReceipt'] -cne 'unverified' -or
            $fields['marker'] -isnot [string] -or $fields['marker'] -cnotmatch '\AAUTH-TEST-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\z' -or
            $fields['plannedCount'] -isnot [int] -or $fields['plannedCount'] -ne 1 -or
            $fields['attemptedCount'] -isnot [int] -or $fields['attemptedCount'] -ne 1 -or
            $fields['observedCount'] -isnot [int] -or $fields['observedCount'] -notin 0,1 -or
            $fields['providerAcceptance'] -isnot [string] -or $fields['providerAcceptance'] -cnotin 'accepted','unknown' -or
            $fields['reviewRequired'] -isnot [bool]) { throw 'Malformed proof.' }
        $accepted = $fields['providerAcceptance'] -ceq 'accepted' -and $fields['observedCount'] -eq 1
        if ($fields['reviewRequired'] -eq $accepted -or
            ($accepted -and ($Status -ne 200 -or $fields['code'] -cne 'AdminProofAccepted')) -or
            (-not $accepted -and ($Status -ne 409 -or $fields['code'] -cne 'TestDeliveryReviewRequired'))) {
            throw 'Inconsistent proof.'
        }
        return @{
            registrationId = $RegistrationId
            audience = 'admin'
            channel = $Channel
            marker = $fields['marker']
            providerAcceptance = $fields['providerAcceptance']
            historyConfirmed = ($fields['observedCount'] -eq 1)
            recipientReceipt = 'unverified'
            reviewRequired = (-not $accepted)
        }
    } finally { $document.Dispose() }
}

function Invoke-AdminProof([string] $Url, [hashtable] $Headers, [hashtable] $Route, [string] $Path) {
    $Route.requestId = [guid]::NewGuid().Guid
    $registrationId = 'admin-proof-' + $Route.requestId
    $stream = $null
    try {
        try {
            $stream = Open-AdminProofReceipt $Path
            # Preserve a lookup coordinate even if the response is lost.
            Write-AdminProofReceipt $stream @{
                registrationId = $registrationId
                audience = 'admin'
                channel = $Route.channel
                providerAcceptance = 'unknown'
                recipientReceipt = 'unverified'
                reviewRequired = $true
            }
        } catch { throw 'Cannot create a new private receipt. No proof requested.' }
        try {
            $response = Invoke-WebRequest -Method POST -Uri "$Url/api/test-delivery/admin-proof-v1" -Headers $Headers -ContentType 'application/json' -Body ($Route | ConvertTo-Json -Compress) -TimeoutSec 90 -MaximumRedirection 0 -MaximumRetryCount 0 -SkipHttpErrorCheck -Verbose:$false -Debug:$false
            $receipt = Read-AdminProofResult $response.Content $response.StatusCode $registrationId $Route.channel
            Write-AdminProofReceipt $stream $receipt
        } catch {
            throw 'Admin proof unconfirmed. Check the private receipt and delivery history. Do not rerun.'
        }
        if ($receipt.reviewRequired) { throw 'Admin proof requires review. Check the private receipt and delivery history. Do not rerun.' }
        [pscustomobject]@{ audience = 'admin'; channel = $Route.channel; providerAcceptance = 'accepted'; recipientReceipt = 'unverified' }
    } finally {
        if ($null -ne $stream) { $stream.Dispose() }
    }
}
