# Deployment

## Configure

Install Node.js 26.x LTS, PowerShell 7.6+, Azure CLI, and azd. Use normal cached/broker/browser login when needed. Clone this repository, then run npm ci.

Use the latest 26.x patch for development and builds. CI selects the latest available patch. The deployed app requests major `26` on Linux Flex Consumption (`FC1`). Azure manages the worker patch level, which can differ from the local build. The runtime upgrade does not change collection or qualify the app for production.

Microsoft lists [Node.js 26 as generally available on Linux](https://learn.microsoft.com/en-us/azure/azure-functions/supported-languages) and [supports it on Flex Consumption](https://learn.microsoft.com/en-us/azure/azure-functions/flex-consumption-plan). Windows support is in preview. Legacy Linux Consumption does not support this version. This template already uses Flex and does not migrate existing resources from another plan.

The [shared Flex host assessment](flex-host-assessment.md) records why the current
pilot is deferred to preserve identity-only storage and durable Table state.

    azd env new auth-notifications
    azd env set AZURE_TENANT_ID <tenant-guid>
    azd env set AZURE_SUBSCRIPTION_ID <subscription-guid>
    azd env set AZURE_LOCATION <region>
    azd env set USER_CHANNELS email,teams
    azd env set ADMIN_CHANNELS email,teams
    azd env set ADMIN_USER_IDS <admin-object-id>
    azd env set PILOT_USER_IDS <pilot-object-id>
    azd env set EMAIL_SENDER_USER_ID <sender-mailbox-object-id>
    azd env set HELPDESK_TEXT "Contact your security helpdesk immediately."
    azd provision

Use a comma-separated list for multiple user IDs. Omit administrator channels/IDs to disable admin notifications. The interactive hook prompts for missing channel selections. Configuration can also be supplied ahead of time for CI. COLLECTION_ENABLED defaults false. ALL_USERS defaults false. TERMINAL_PAYLOAD_RETENTION_DAYS defaults to 0, which disables automatic payload compaction.

After approving a retention period, set `TERMINAL_PAYLOAD_RETENTION_DAYS` from 1 through 36500 and reprovision. This removes old terminal delivery details while keeping permanent deduplication tombstones. See [operations](operations.md) before enabling it.

The template creates a resource group, Flex Consumption Function, user-assigned identity, storage, workspace, Application Insights, and a Teams bot only when Teams is selected. Review Azure region availability, pricing, and tenant licensing before broader deployment. Polling requires available Entra audit retention and Graph access; email recipients/sender need Exchange mailboxes and Teams recipients need Teams service access.

## Graph permissions

    ./scripts/Configure-Permissions.ps1 -WhatIf
    ./scripts/Configure-Permissions.ps1

This explicit step grants tenant-wide AuditLog.Read.All and User.Read.All to the exact deployed managed identity. Pilot scope limits notification recipients, not those read permissions. It does not grant Mail.Send or Teams installation privileges.

## Email sender

Use a dedicated existing mailbox. Configure Exchange Online RBAC for Applications for the deployed managed identity, granting Application Mail.Send scoped to only that mailbox. Do not also grant unscoped Entra Mail.Send; permissions are additive.

From a normal Connect-ExchangeOnline session, create the Exchange service-principal reference using AZURE_WORKLOAD_CLIENT_ID and AZURE_WORKLOAD_PRINCIPAL_ID, then an exact mailbox management scope and role assignment. Verify with Test-ServicePrincipalAuthorization against the sender and a different mailbox. Follow the [Microsoft application RBAC procedure](https://learn.microsoft.com/en-us/exchange/permissions-exo/application-rbac). Record exact created object names for cleanup. No Exchange objects are created by provisioning hooks.

## Teams

Generate the personal package, then publish/install it for an explicit pilot:

    ./scripts/New-TeamsAppPackage.ps1
    ./scripts/Install-TeamsApp.ps1 -AdminUpn <admin-UPN> -UserId <pilot-object-id>

The installer checks the deployed identity, personal-scope manifest, published version, and recorded catalog ID. It records package hashes, catalog and installation ownership, and update state in the azd environment. It refuses silent package updates, downgrade, or replacement of a missing recorded app; use `-AdoptExisting` only after reviewing an app created outside the current receipt. Use `-UpdateExisting` for an intentional higher package version and `-WhatIf` for a plan. If normal Graph PowerShell WAM fails with a missing window handle, `-UseCachedWam` tries the selected administrator's existing broker session without opening a device-code flow. Missing cache/consent remains an authentication blocker.

Teams availability is a separate administration step. When installation returns App is blocked by app permission policy, use Teams admin center or Teams PowerShell to allow this app for the pilot. In Teams PowerShell, Get-M365TeamsApp requires the **catalog ID** saved as TEAMS_CATALOG_APP_ID, not the manifest/bot client ID:

    Connect-MicrosoftTeams -TenantId <tenant-id> -AccountId <admin-UPN>
    Get-M365TeamsApp -Id <catalog-id>
    Update-M365TeamsApp -Id <catalog-id> -AppAssignmentType UsersAndGroups -OperationType Add -Users <pilot-object-id>

Teams PowerShell also supports -DisableWAM for normal browser authentication when required by the host. Verify the connected tenant before changes. A newly published app can be visible in app management while Graph catalog queries do not yet return it; wait for availability propagation and retry the same recorded app instead of creating another one.

If a send returns TeamsHttp403_BotDisabledByAdmin, verify the app is unblocked and available to the recipient. [Microsoft documents up to 24 hours for availability changes](https://learn.microsoft.com/en-us/microsoftteams/app-centric-management). An installed app alone does not prove sending is permitted; do not broaden tenant policy just to work around propagation.

The bot must receive the personal installation event before delivery works. Runtime identity is not granted catalog or installation permissions. The current installer deliberately limits automatic installation to configured PILOT_USER_IDS; additional administrator recipients need personal installation through your normal Teams administration process.

The package requires valid public developer/privacy/terms URLs supplied by the administrator. Personal Teams messages are supported; Teams channel webhooks are not part of this milestone.

## Deploy and activate

    npm test
    azd deploy

This repository vendors the reviewed `notification-contracts@1.0.0` and
`deployment-validation@1.1.1` components from `azd-reference`. The exact source
revisions and file hashes are recorded in `azd-components.lock.json`; deployment
does not fetch components at runtime. Keep solution-specific detection, routing,
Bot Service lifecycle, and delivery state in this repository.

Run the shared validation wrapper after provisioning:

    ./scripts/Test-Deployment.ps1
    ./scripts/Test-Deployment.ps1 -TestDelivery -UserId <pilot-object-id> -Channel teams

The first command is read-only and produces a redacted report under
`reports/`. The delivery mode is an explicit live notification test and requires
collection to remain disabled.

The deploy hook builds the package and deploys it with remote build disabled. Validate selected delivery routes before enabling collection:

    azd env set COLLECTION_ENABLED true
    azd provision

The first enabled cycle establishes its start boundary. Register a method afterward with a pilot account and verify actual receipt on each chosen channel. Automatic method registration on behalf of a user is not included. Pause by setting COLLECTION_ENABLED=false and reprovisioning.

## Scoped email setup script

After setting EMAIL_SENDER_USER_ID, run scripts/Configure-Exchange.ps1 -AdminUpn <administrator-UPN>. Use -WhatIf for a read-only plan and -OtherMailbox <different-mailbox> to verify that the send scope excludes another mailbox. On hosts where WAM cannot acquire a window handle, -DisableWAM selects normal Exchange browser authentication. The script checks the connected Exchange tenant before changing objects.

## Delivery proof

With collection disabled and an explicit pilot configured, run scripts/Test-NotificationDelivery.ps1 -UserId <pilot-object-id>. Add -Channel teams or -Channel email to test only configured routes for that channel, -HealthOnly to check readiness without sending, or -WhatIf to preview the send. Channel selection filters both user and administrator routes; inspect the returned recipient IDs to establish which audience was tested. The command checks the Azure target and keeps the Function key in memory. Before submitting a test delivery, the script requires `testDeliveryRouteAccounting: "v1"` in the Function health response. Health-only checks also work with older deployments. If the outcome is incomplete or uncertain, review the synthetic delivery records and provider evidence before considering another test. Do not rerun based on the error.

For direct API use, POST to /api/test-delivery with a Function key in the x-functions-key header and JSON body containing userId. Only a configured pilot user is accepted; channels and administrator destinations come from deployment configuration. This creates labeled synthetic delivery records and can send real notifications. It cannot accept arbitrary recipients or run while collection is enabled. An incomplete set of observed route outcomes returns HTTP 409 with code `TestDeliveryIncomplete`, the synthetic registration ID, and planned and observed counts. Review the delivery records for that registration. Confirm receipt separately from an accepted provider result.

### Isolate one administrator delivery

The ordinary pilot test can send to several people. For a separately authorized
administrator check, use PowerShell 7.6+ and pass all four parameters to
`scripts/Test-NotificationDelivery.ps1` together.

| Parameter | Purpose |
| --- | --- |
| `-UserId` | Explicit pilot whose synthetic registration appears in the notification |
| `-AdminUserId` | One configured administrator object ID |
| `-Channel` | One configured administrator channel, `teams` or `email` |
| `-ReceiptPath` | Absolute path to a new private JSON file outside any Git working tree |

Use an existing private local directory with no links or reparse points.
On Unix use mode 0700. The file is created exclusively with mode 0600.
On Windows use a private local directory on an ACL-capable volume. The script
requests an owner-only file ACL at creation. Keep receipts out of synchronized
folders, transcripts and tickets. Use `-WhatIf` to preview without creating a
file or submitting the proof. Check health separately with `-HealthOnly`.

Keep collection paused and all-users mode off. Check the intended tenant,
pilot, administrator and channel against the deployed revision. A Teams proof
still requires the existing personal installation and bound conversation.
Keep the pilot and administrator distinct when they share a channel. The
ordinary planner gives the user message precedence on a shared destination,
so the proof refuses that selection. It never sends to another configured
administrator or the pilot as a fallback.

The script requires both v1 capabilities on health and makes one POST to the
Function-key-protected `/api/test-delivery/admin-proof-v1` route. Its flat
request contains exactly `tenantId`, `pilotId`, `audience` (admin), `channel`,
`recipientId` and a fresh UUID v4 `requestId`. It deliberately omits the
legacy `userId`. Duplicate fields, including escaped duplicates, are rejected
in the received body. An intermediary that rewrites JSON before the Function
receives it can erase that evidence. The handler validates the effective
configured route before storage initialization. It inserts the single row
directly as `sending`. A conflicting insert or missing claim ETag stops the
attempt. No proof is queued for timer dispatch.

Before the POST the private file records a synthetic registration ID and an
unconfirmed outcome. A validated response adds a random `AUTH-TEST-` marker
also visible in the test email or Teams card. The marker is generated only
for the outgoing proof and stays out of the stored job and v1 envelope.
Use the private receipt to compare the exact marker with the intended
administrator's independent observation on that channel. Record the reviewed
revision, route and observation separately in restricted evidence. A provider
acknowledgement does **not** establish receipt. The script never promotes
`recipientReceipt` beyond `unverified`.

A 409 requiring review can preserve a marker even when storage confirmation
was lost. `historyConfirmed` reports acknowledgement of the completion write.
`providerAcceptance` can be `accepted` while history remains uncertain.
A lost or invalid response can leave just the initial file. A local I/O
failure can also make the file incomplete. Treat either as unresolved.
**Do not rerun** or enable collection based on this result. See the
[read-only sending lookup](operations.md#investigate-an-uncertain-synthetic-attempt).
The file has no automatic expiry. Remove it according to the operator's
private evidence policy after reconciliation. Provider copies and ordinary
delivery-history retention are separate.

For a read-only audit replay, set AZURE_TENANT_ID and optionally AUDIT_INSPECTION_HOURS (1 through 168), then run npx tsx scripts/Inspect-Audits.ts. Output is aggregate counts; it does not send notifications or store raw audit records.

## Contributor validation

Use PowerShell 7.6+, Node.js 26.x LTS and Pester 6.2.0:

```powershell
Install-Module Pester -RequiredVersion 6.2.0 -Scope CurrentUser -Force
./scripts/Test-Repository.ps1
```

The registered lifecycle runner imports the exact Pester version for both local
and CI execution, logs the actual runtime/module versions and requires every
selected test to pass. The repository validator also runs the Node tests, build,
Bicep compile and whitespace check. Windows CI verifies the official PowerShell
7.6.6 archive hash before using that runtime; its initial runner shell only
bootstraps the verified archive.

The immutable deployment-validation 1.1.1 bundle at Reference revision
`0c96cc89c554ffc3b3ca82ceda12da6591e816c1` retains its upstream 7.2 manifest
minimum. That frozen metadata does not change this repository's supported 7.6+
requirement. Refresh component bytes only through a reviewed canonical release
and lock update; never hand-edit the vendored module.