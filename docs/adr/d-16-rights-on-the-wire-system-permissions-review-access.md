# D-16 Rights on the wire, system permissions, review access

- **Status:** Accepted
- **Source:** [MASTER_PLAN.md D-16](../planning/MASTER_PLAN.md) (full rationale and cross-references)

- **Decision.**
  - Every folder and document representation, including list items, carries `rights: string[]`, using camelCase bit names (`readMeta`, `readContent`, `download`, `annotate`, `editMeta`, `editContent`, `create`, `delete`, `manageAcl`, `viewUnredacted`, `redact`, `startWorkflow`, `manageRecords`). List items also carry `lock`, `legalHold`, `status` and `processingStage`.
  - **System permissions are role-based** and separate from ACLs: `admin.users`, `admin.roles`, `admin.templates`, `admin.volumes`, `admin.pipeline`, `admin.workflows`, `capture.review`, `records.manage`, `records.legal_hold`, `records.dispose_approve`, `audit.read`, `audit.export`, `acl.break_glass`.
  - System roles: `admin`, `indexer`, `records-manager`, `auditor`.
  - **Roles never bypass the ACL for content**, as in CONC. CORE's "scoped bypasses" are removed. Admin break-glass requires a reason and emits a high-severity audit event.
  - **Review access** requires `capture.review` **and** EDIT_META on the target folder. No new right bit, which settles PIPE's "review bit".
  - UI's `viewOriginal` becomes `viewUnredacted`.

- **Revised 2026-12-10 by D-35:** permissions and system roles are tenant-scoped; operators hold separate `platform.*` permissions that never grant tenant content.
