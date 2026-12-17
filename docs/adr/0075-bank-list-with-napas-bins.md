# ADR 0075: The bank list with NAPAS BINs is part of the contracts

Status: accepted (2026-12-17). MW-378, #948.

## Context

The bank select of first-time setup step 4 offers 15 banks, and `BankAccountSchema.bankBin` (ADR 0029) needs the NAPAS BIN of the chosen one for the VietQR payload. No package listed banks with their BIN (gap B-68).

## Decision

- The contracts package exports `BANKS`: 15 entries of `{ name, bin }` in the order the select shows them.
- It is a constant, not a route or a user setting: a BIN is a fact about a bank, not a choice of the user. Web and services import the same list.
- Source of the BINs: the public VietQR bank list, `GET https://api.vietqr.io/v2/banks`, read on 2026-12-17 (78 banks). Each entry was matched by the bank code `VCB`, `ICB`, `BIDV`, `VBA`, `TCB`, `MB`, `ACB`, `VPB`, `TPB`, `STB`, `HDB`, `VIB`, `SHB`, `OCB`, `MSB`.
- The names are the ones in MW-378. They match the source's `shortName`, except `MB Bank` (`MBBank` there).
- The reserved sample BIN `970400` of ADR 0029 is not in the list, so sample accounts never pass for a listed bank.

## Consequences

- Nothing is fetched at run time. A new bank or a changed BIN is a change of the list and of its test.
- `bankBin` stays any six digits: accounts are not restricted to listed banks.
- The list holds no sender addresses or DKIM domains; those stay in the admin sender map.
- "Other bank (type the name)" has no BIN. This decision does not settle it (question Q-AN).
