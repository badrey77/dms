# D-29 Not in v1

- **Status:** Accepted
- **Source:** [MASTER_PLAN.md D-29](../planning/MASTER_PLAN.md) (full rationale and cross-references)

- ~~No Postgres RLS~~. **Revised 2026-12-10 by D-33: RLS is mandatory from Phase 0** for tenant isolation. ACL (document-level) enforcement stays in the application.
- No `fs` volumes.
- No deny ACEs (D-02).
- No desktop client (Q-27).
- No visual workflow designer.
- No app-level envelope encryption or per-document keys. (**Revised by D-36:** per-tenant KMS keys and tenant-level crypto-shredding are in v1.)
- Office add-ins come after B6.
- **Read with:** CORE §3.1 "option for later"; CONC ADR-14.
