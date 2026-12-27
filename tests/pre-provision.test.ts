import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { promisify } from "node:util";

const run = promisify(execFile);
const root = new URL("../", import.meta.url);
const retentionKey = "TERMINAL_PAYLOAD_RETENTION_DAYS";

test("pre-provision includes retention in the saved environment copy", async () => {
  const hook = await readFile(
    new URL("scripts/Pre-Provision.ps1", root),
    "utf8",
  );
  const copyList = hook.match(
    /foreach \(\$name in @\(([^\r\n]*)\)\) \{\s*\[Environment\]::SetEnvironmentVariable\(\$name, \(Get-EnvironmentValue \$name\), 'Process'\)/,
  );
  assert.ok(copyList, "expected the saved environment copy loop");
  assert.ok(copyList[1].includes(`'${retentionKey}'`));
});

const offlineHook = String.raw`
$ErrorActionPreference = 'Stop'
$tenant = '00000000-0000-4000-8000-000000000001'
$subscription = '00000000-0000-4000-8000-000000000002'
$saved = @{
    AZURE_TENANT_ID = $tenant
    AZURE_SUBSCRIPTION_ID = $subscription
    AZURE_ENV_NAME = 'offline'
    USER_CHANNELS = 'teams'
    COLLECTION_ENABLED = 'false'
    AUDIT_OVERLAP_MINUTES = '60'
    ALL_USERS = 'false'
    HELPDESK_TEXT = 'Offline fixture'
}
if ($env:OFFLINE_SHARED_WORKSPACE) {
    $saved['AZD_MONITOR_WORKSPACE_RESOURCE_ID'] = "/subscriptions/$subscription/resourceGroups/foundation/providers/Microsoft.OperationalInsights/workspaces/shared"
    $saved['AZD_MONITOR_WORKSPACE_LOCATION'] = 'westus2'
    $saved['AZURE_LOCATION'] = 'westus2'
}
if ($env:OFFLINE_SAVED_RETENTION) {
    $saved['TERMINAL_PAYLOAD_RETENTION_DAYS'] = $env:OFFLINE_SAVED_RETENTION
}
function az {
    $global:LASTEXITCODE = 0
    if ($args[0] -eq 'account' -and $args[1] -eq 'show') {
        return (@{ tenantId = $tenant; id = $subscription } | ConvertTo-Json -Compress)
    }
    if ($env:OFFLINE_SHARED_WORKSPACE -and $args[0] -eq 'group' -and
        $args[1] -eq 'show' -and $args[3] -eq 'foundation' -and $args[5] -eq $subscription) {
        return '{"environment":null}'
    }
    if ($env:OFFLINE_SHARED_WORKSPACE -and $args[0] -eq 'resource' -and
        $args[1] -eq 'show' -and $args[3] -eq $saved.AZD_MONITOR_WORKSPACE_RESOURCE_ID -and $args[5] -eq $subscription) {
        Write-Host 'offline workspace checked'
        return (@{ id = $saved.AZD_MONITOR_WORKSPACE_RESOURCE_ID; location = 'westus2'; state = 'Succeeded' } | ConvertTo-Json -Compress)
    }
    throw "Unexpected az command: $args"
}
function azd {
    if ($args.Count -eq 8 -and $args[0] -eq '-C' -and $args[2] -eq 'env' -and
        $args[3] -eq 'get-value' -and $args[5] -eq '-e' -and $args[6] -eq 'offline' -and
        $args[7] -eq '--no-prompt' -and
        $args[4] -in @('AZD_MONITOR_WORKSPACE_RESOURCE_ID', 'AZD_MONITOR_WORKSPACE_LOCATION', 'AZURE_LOCATION', 'AZURE_SUBSCRIPTION_ID')) {
        $key = $args[4]
    } elseif ($args.Count -eq 3 -and $args[0] -eq 'env' -and $args[1] -eq 'get-value') {
        $key = $args[2]
    } else {
        throw "Unexpected azd command: $args"
    }
    $global:LASTEXITCODE = 1
    if ($saved.ContainsKey($key)) {
        $global:LASTEXITCODE = 0
        $saved[$key]
    }
}
function Read-Host { throw 'Unexpected interactive prompt' }
function node {
    if ($args[-2] -ne '--eval') { throw "Unexpected node command: $args" }
    $args[-1] += '; console.log("offline retention=" + parseConfig(process.env).terminalPayloadRetentionDays);'
    $output = & $env:OFFLINE_NODE @args
    $global:LASTEXITCODE = $LASTEXITCODE
    $output | Write-Host
}
& ./scripts/Pre-Provision.ps1
`;

test("pre-provision validates saved retention and defaults when azd has no value", async (t) => {
  const options = { cwd: root, timeout: 15_000 };
  const pwshArgs = ["-NoProfile", "-NonInteractive", "-Command"];
  let version: string;
  try {
    ({ stdout: version } = await run(
      "pwsh",
      [...pwshArgs, "$PSVersionTable.PSVersion.ToString()"],
      options,
    ));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    t.skip("PowerShell 7.6 or later is required to run the hook");
    return;
  }
  const [major, minor] = version.trim().split(".").map(Number);
  if (major < 7 || (major === 7 && minor < 6)) {
    t.skip(`PowerShell ${version.trim()} is below the hook's 7.6 minimum`);
    return;
  }

  for (const { name, saved, expected, shared = false } of [
    {
      name: "saved value overrides inherited value",
      saved: "30",
      expected: 30,
    },
    {
      name: "missing saved value uses the parser default",
      saved: "",
      expected: 0,
    },
    {
      name: "saved shared workspace is rechecked before configuration",
      saved: "",
      expected: 0,
      shared: true,
    },
  ]) {
    await t.test(name, async () => {
      const { stdout, stderr } = await run("pwsh", [...pwshArgs, offlineHook], {
        ...options,
        env: {
          ...process.env,
          AZD_NON_INTERACTIVE: "true",
          [retentionKey]: "invalid-inherited-value",
          OFFLINE_SAVED_RETENTION: saved,
          OFFLINE_SHARED_WORKSPACE: shared ? "true" : "",
          OFFLINE_NODE: process.execPath,
        },
      });
      assert.equal(stdout.split(/\r?\n/).includes("offline workspace checked"), shared);
      assert.ok(
        stdout.split(/\r?\n/).includes(`offline retention=${expected}`),
        `${stdout}\n${stderr}`,
      );
    });
  }
});
