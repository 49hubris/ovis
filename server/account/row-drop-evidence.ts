import type { AccountJoinedRow } from "../../shared/account-snapshot.ts";

export type RemovalReason = "remove" | "block" | "revoke" | "revoke_all";
export interface RowDrop {
  readonly row: string;
  readonly admit_no: number;
  readonly how: RemovalReason;
  readonly journalled?: number;
}

export function rowDrop(row: AccountJoinedRow | undefined, how: RemovalReason): RowDrop | undefined {
  return row && { row: row.id, admit_no: row.origin.admit_no, how };
}

export function isRowDrop(value: unknown): value is RowDrop {
  return typeof value === "object" && value !== null &&
    "row" in value && typeof value.row === "string" &&
    "admit_no" in value && typeof value.admit_no === "number" && Number.isSafeInteger(value.admit_no) && value.admit_no > 0 &&
    "how" in value && (value.how === "remove" || value.how === "block" || value.how === "revoke" || value.how === "revoke_all") &&
    (!("journalled" in value) || (typeof value.journalled === "number" && Number.isSafeInteger(value.journalled) && value.journalled > 0));
}
