/**
 * Shared table column definition.
 *
 * Kept in a `.ts` module rather than exported from `UiTable.vue`: the ambient
 * `*.vue` shim in `env.d.ts` only declares a default export, so named type
 * imports from SFCs do not type-check.
 */
export interface UiTableColumn<Row> {
  key: string;
  label: string;
  width?: string;
  align?: "left" | "center" | "right";
  formatter?: (row: Row, value: unknown) => string;
}
