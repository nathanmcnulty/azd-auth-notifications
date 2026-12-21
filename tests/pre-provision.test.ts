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
if ($env:OFFLINE_SAVED_RETENTION) {
    $saved['TERMINAL_PAYLOAD_RETENTION_DAYS'] = $env:OFFLINE_SAVED_RETENTION
}
function az {
    if ($args[0] -ne 'account' -or $args[1] -ne 'show') {
        throw "Unexpected az command: $args"
    }
    @{ tenantId = $tenant; id = $subscription } | ConvertTo-Json -Compress
}
function azd {
    if ($args.Count -ne 3 -or $args[0] -ne 'env' -or $args[1] -ne 'get-value') {
        throw "Unexpected azd command: $args"
    }
    $key = $args[2]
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
    & $env:OFFLINE_NODE @args
    $global:LASTEXITCODE = $LASTEXITCODE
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

  for (const { name, saved, expected } of [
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
  ]) {
    await t.test(name, async () => {
      const { stdout } = await run("pwsh", [...pwshArgs, offlineHook], {
        ...options,
        env: {
          ...process.env,
          AZD_NON_INTERACTIVE: "true",
          [retentionKey]: "invalid-inherited-value",
          OFFLINE_SAVED_RETENTION: saved,
          OFFLINE_NODE: process.execPath,
        },
      });
      assert.ok(
        stdout.split(/\r?\n/).includes(`offline retention=${expected}`),
      );
    });
  }
});
