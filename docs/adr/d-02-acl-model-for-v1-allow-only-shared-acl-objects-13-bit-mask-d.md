# D-02 ACL model for v1: allow-only, shared ACL objects, 13-bit mask; deny reserved

- **Status:** Accepted
- **Source:** [MASTER_PLAN.md D-02](../planning/MASTER_PLAN.md) (full rationale and cross-references)

- **Decision.**
  - Use CONC §2.1: shared `acl` objects, the effective `acl_id` and `acl_inherited` denormalized on `folder`/`document`, copy-on-break inheritance, the `readable_acl_ids` SQL filter, and 404 instead of 403 when the caller lacks READ_META.
  - **v1 evaluates allow entries only.** `acl_entry.deny_mask` exists but has `CHECK (deny_mask = 0)`. Evaluation code in `@dms/domain/rights` is written as `allow & ~deny` from day one, so enabling deny later means dropping the check, adding UI, and nothing else.
  - The rights enum is **CONC's 13 bits**: READ_META, READ_CONTENT, DOWNLOAD, ANNOTATE, EDIT_META, EDIT_CONTENT, CREATE, DELETE, MANAGE_ACL, VIEW_UNREDACTED, REDACT, START_WORKFLOW, MANAGE_RECORDS. CORE's 10-bit enum is dropped.

- **Note (D-32):** `everyone` means all users of the tenant; ACLs never span tenants.
