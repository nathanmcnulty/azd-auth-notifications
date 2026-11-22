# Security policy

## Reporting a vulnerability

Report suspected vulnerabilities privately through GitHub's **Report a vulnerability** flow on the repository Security tab. Do not open a public issue or include credentials, tokens, tenant identifiers, callback URLs, recipient addresses, Graph audit records, or other sensitive data in a report.

If private reporting is unavailable, contact the repository owner privately through the GitHub profile and include only the minimum detail needed to establish contact. Include the affected component, deployment mode, reproducible behavior, and suggested mitigation when available.

## Supported versions

Only the current `main` branch is supported for security fixes. This repository has no published releases. Older branches and copies are not supported.

## Response targets

The sole maintainer aims to acknowledge a private report within 7 calendar days and provide an initial triage or next-steps decision within 14 calendar days. These are targets, not a guarantee of emergency staffing or remediation time.

## Safe disclosure

Keep vulnerability details private until impact has been assessed and a fix, mitigation, or coordinated-disclosure decision is available. Share only the minimum reproduction detail needed through the private reporting channel and coordinate a public disclosure timeline with the maintainer. Do not publish credentials, tenant-specific values, user or recipient data, Graph audit records, callback URLs, or sensitive deployment output in issues, pull requests, examples, or release bundles.

## Scope

The initial implementation is under dev-tenant validation and is not production validated. Never commit credentials, signing keys, connection strings, callback secrets, or production configuration while development continues.
