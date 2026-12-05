<script lang="ts">
export interface UiTableColumn<Row> {
  key: string;
  label: string;
  width?: string;
  align?: "left" | "center" | "right";
  formatter?: (row: Row, value: unknown) => string;
}
</script>

<script setup lang="ts" generic="T">
const props = withDefaults(
  defineProps<{
    columns: UiTableColumn<T>[];
    rows: T[];
    rowKey?: string | ((row: T, index: number) => string | number);
    loading?: boolean;
    emptyText?: string;
  }>(),
  {
    loading: false,
    emptyText: "—",
  },
);

function cellValue(row: T, key: string): unknown {
  return (row as Record<string, unknown>)[key];
}

function displayCell(row: T, column: UiTableColumn<T>): string {
  const value = cellValue(row, column.key);
  if (column.formatter !== undefined) return column.formatter(row, value);
  if (value === null || value === undefined || value === "") return "—";
  return String(value);
}

function rowKeyOf(row: T, index: number): string | number {
  if (typeof props.rowKey === "function") return props.rowKey(row, index);
  if (typeof props.rowKey === "string") {
    const value = cellValue(row, props.rowKey);
    if (typeof value === "string" || typeof value === "number") return value;
  }
  return index;
}
</script>

<template>
  <div class="ui-table-wrap" :aria-busy="loading || undefined">
    <table class="ui-table">
      <thead>
        <tr>
          <th
            v-for="column in columns"
            :key="column.key"
            scope="col"
            :style="{ width: column.width, textAlign: column.align ?? 'left' }"
          >
            {{ column.label }}
          </th>
        </tr>
      </thead>
      <tbody v-if="loading">
        <tr>
          <td :colspan="columns.length" class="ui-table__state">
            <slot name="loading">…</slot>
          </td>
        </tr>
      </tbody>
      <tbody v-else-if="rows.length === 0">
        <tr>
          <td :colspan="columns.length" class="ui-table__state">
            <slot name="empty">{{ emptyText }}</slot>
          </td>
        </tr>
      </tbody>
      <tbody v-else>
        <tr v-for="(row, index) in rows" :key="rowKeyOf(row, index)">
          <td
            v-for="column in columns"
            :key="column.key"
            :style="{ textAlign: column.align ?? 'left' }"
          >
            <slot
              v-if="$slots[`cell-${column.key}`]"
              :name="`cell-${column.key}`"
              :row="row"
              :value="cellValue(row, column.key)"
              :index="index"
            />
            <template v-else>{{ displayCell(row, column) }}</template>
          </td>
        </tr>
      </tbody>
    </table>
  </div>
</template>

<style scoped>
.ui-table-wrap {
  width: 100%;
  overflow-x: auto;
  border: 1px solid var(--border);
  border-radius: var(--radius);
  background: var(--bg-elevated);
}

.ui-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;
}

.ui-table th {
  padding: var(--space-3);
  border-bottom: 1px solid var(--border);
  background: var(--bg-subtle);
  color: var(--fg-muted);
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.02em;
  white-space: nowrap;
}

.ui-table td {
  padding: var(--space-3);
  border-bottom: 1px solid var(--border);
  color: var(--fg);
  vertical-align: middle;
}

.ui-table tbody tr:last-child td {
  border-bottom: none;
}

.ui-table tbody tr:hover {
  background: var(--bg-hover);
}

.ui-table__state {
  padding: var(--space-6) var(--space-3);
  color: var(--fg-muted);
  text-align: center;
}
</style>
