# ADR 0081: Bank signature result of a read test check

Status: accepted (2026-12-17). #953.

## Context

First-time setup shows, for each bank account whose test transaction was read, that the bank signature (DKIM) was valid. `BankMailSettingSchema` (ADR 0079) says only that the check is `read`.

## Decision

`BankMailSettingSchema` gains two optional fields, both absent unless `testState` is `read`:

| Field | Type | Meaning |
| --- | --- | --- |
| `dkimVerified` | `true` | The test mail carried a valid DKIM signature of the mapped bank domain |
| `testReadAt` | ISO date-time | When `ingest` read the test receipt |

- `dkimVerified` is not stored. Only authenticated mail reaches the test check, so it follows from the state `read`. There is no `false`: mail that fails the check is rejected and answers nothing.
- `testReadAt` is stored in `ingest.bank_mail_setting.test_read_at`. Restarting the check, or changing the sender, bank or account digits, clears it.
- For an unknown layout read by the model, `testReadAt` is the time the model's answer was verified, not the arrival of the mail. The timeout still counts from the arrival (ADR 0079).

## Consequences

- Additive contract change; no existing route or event changes.
- A check read before this change has `dkimVerified` and no `testReadAt`.
