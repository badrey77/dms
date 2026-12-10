/**
 * Rights (D-02, D-16): CONC's 13-bit mask. Bit values are stored in `acl_entry.allow_mask` and must never
 * change. Wire names (camelCase, bit order) are what the API returns in `rights: string[]`.
 */
export const Rights = {
  READ_META: 1 << 0,
  READ_CONTENT: 1 << 1,
  DOWNLOAD: 1 << 2,
  ANNOTATE: 1 << 3,
  EDIT_META: 1 << 4,
  EDIT_CONTENT: 1 << 5,
  CREATE: 1 << 6,
  DELETE: 1 << 7,
  MANAGE_ACL: 1 << 8,
  VIEW_UNREDACTED: 1 << 9,
  REDACT: 1 << 10,
  START_WORKFLOW: 1 << 11,
  MANAGE_RECORDS: 1 << 12,
} as const;

export type RightKey = keyof typeof Rights;
export type RightBit = (typeof Rights)[RightKey];

/** Every bit set (8191). */
export const ALL_RIGHTS = 0b1_1111_1111_1111;
export const NO_RIGHTS = 0;

/** Wire names (D-16), index i = bit i. Keep in sync with `RIGHT_NAMES` in @dms/contracts (tested in core). */
export const RIGHT_WIRE_NAMES = [
  'readMeta',
  'readContent',
  'download',
  'annotate',
  'editMeta',
  'editContent',
  'create',
  'delete',
  'manageAcl',
  'viewUnredacted',
  'redact',
  'startWorkflow',
  'manageRecords',
] as const;
export type RightName = (typeof RIGHT_WIRE_NAMES)[number];

const contributor =
  Rights.READ_META |
  Rights.READ_CONTENT |
  Rights.DOWNLOAD |
  Rights.ANNOTATE |
  Rights.EDIT_META |
  Rights.EDIT_CONTENT |
  Rights.CREATE |
  Rights.START_WORKFLOW;

/** UI presets (CONC §2.1). Presets are only a UI convenience; masks are what is stored. */
export const PRESETS = {
  viewer: Rights.READ_META | Rights.READ_CONTENT,
  reader: Rights.READ_META | Rights.READ_CONTENT | Rights.DOWNLOAD,
  contributor,
  editor: contributor | Rights.DELETE | Rights.REDACT,
  owner: ALL_RIGHTS,
} as const;
export type PresetName = keyof typeof PRESETS;

/** Clamp to the 13 defined bits. */
export function normalizeMask(mask: number): number {
  return mask & ALL_RIGHTS;
}

/** True when every bit of `required` is in `mask`. */
export function hasRights(mask: number, required: number): boolean {
  const r = normalizeMask(required);
  return (mask & r) === r;
}

export function rightBit(name: RightName): number {
  const i = RIGHT_WIRE_NAMES.indexOf(name);
  if (i < 0) throw new Error(`Unknown right "${String(name)}"`);
  return 1 << i;
}

/** Mask → wire names, in bit order. */
export function toWireNames(mask: number): RightName[] {
  const out: RightName[] = [];
  RIGHT_WIRE_NAMES.forEach((name, i) => {
    if (mask & (1 << i)) out.push(name);
  });
  return out;
}

/** Wire names → mask. Unknown names throw. */
export function fromWireNames(names: readonly string[]): number {
  return names.reduce((m, n) => m | rightBit(n as RightName), 0);
}

/** The preset whose mask equals `mask` exactly, if any. */
export function presetOf(mask: number): PresetName | null {
  const m = normalizeMask(mask);
  for (const [name, value] of Object.entries(PRESETS) as [PresetName, number][]) if (value === m) return name;
  return null;
}
