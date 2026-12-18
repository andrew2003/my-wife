# ADR 0088: The bank-mail setting carries the memo of the test mail

Status: accepted (2026-12-18). MW-466, #1093.

## Context

The result line of setup step 4 shows the content read from the test mail (owner answer Q-0026, 1C). `BankMailSettingSchema` carried only the state of the check, the read time and the signature result (ADR 0081).

## Decision

- `BankMailSettingSchema` gains the optional `testReadMemo`, at most `BANK_MAIL_TEST_MEMO_MAX` (200) characters. The limit protects the storage and the screen; it is not a business setting.
- It is the memo of the verified receipt, so for a parser read and for a model read alike it is text taken from the mail. A transfer code is shown as part of that memo; `ingest` does not extract or judge codes.
- It is present only while `testState` is `read`, and absent when the mail has no memo. Restarting the check, resetting it or failing to announce the read drops it.
- It is untrusted email text (principle 6). `ingest` removes control and format characters, joins white space and cuts it to the limit. It is never logged, never put in an event and never read as an instruction. A client shows it as plain text.
- `ingest` keeps this copy in `bank_mail_setting.test_read_memo` (unencrypted, row-level security, like the facts of a receipt). Deleting stored mail text does not touch it, and nothing else of the mail is kept with it.

## Consequences

The web can show the result line. A check that was read before this change has no memo until it is started again.
