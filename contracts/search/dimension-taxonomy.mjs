import { readFileSync } from "node:fs";
import { validate } from "./validate.mjs";

const dimensionSchema = JSON.parse(
  readFileSync(
    new URL("./schemas/dimension.schema.json", import.meta.url),
    "utf8",
  ),
);
const taxonomySchema = JSON.parse(
  readFileSync(
    new URL("./schemas/taxonomy.schema.json", import.meta.url),
    "utf8",
  ),
);

const DEFINITION_PROPERTY_BY_KIND = {
  category: "nodes",
  intent: "codes",
  frequency: "buckets",
};

const DEFINITION_PROPERTIES = ["nodes", "codes", "buckets"];
const FREQUENCY_TOLERANCE = 1e-9;

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function findCycle(nodes, indexById) {
  const state = new Map();

  for (const start of nodes) {
    if (state.get(start.id) === "done") continue;

    const path = [];
    let current = start;

    while (current !== undefined) {
      const status = state.get(current.id);
      if (status === "done") break;
      if (status === "visiting") {
        const cycleStart = path.indexOf(current.id);
        return [...path.slice(cycleStart), current.id];
      }

      state.set(current.id, "visiting");
      path.push(current.id);

      if (!Object.hasOwn(current, "parent_id")) break;
      current = nodes[indexById.get(current.parent_id)];
    }

    for (const id of path) state.set(id, "done");
  }

  return null;
}

function categoryErrors(nodes) {
  if (!Array.isArray(nodes)) return [];
  if (nodes.length === 0) {
    return ["$.definition.nodes: expected at least 1 node"];
  }

  const structurallyValid = nodes.every(
    (node) =>
      isPlainObject(node) &&
      typeof node.id === "string" &&
      node.id.length > 0 &&
      typeof node.label === "string" &&
      Number.isInteger(node.level) &&
      (!Object.hasOwn(node, "parent_id") ||
        (typeof node.parent_id === "string" && node.parent_id.length > 0)),
  );
  if (!structurallyValid) return [];

  const errors = [];
  const indexById = new Map();
  let hasDuplicateId = false;

  nodes.forEach((node, index) => {
    if (indexById.has(node.id)) {
      hasDuplicateId = true;
      errors.push(
        `$.definition.nodes[${index}].id: duplicate node id "${node.id}"`,
      );
    } else {
      indexById.set(node.id, index);
    }
  });

  if (hasDuplicateId) return errors;

  const roots = nodes
    .map((node, index) => ({ node, index }))
    .filter(({ node }) => !Object.hasOwn(node, "parent_id"));

  if (roots.length !== 1) {
    const detail =
      roots.length === 0
        ? "found 0"
        : `found ${roots.length} (${roots.map(({ node }) => node.id).join(", ")})`;
    errors.push(
      `$.definition.nodes: expected exactly one root (node without parent_id), ${detail}`,
    );
  }

  let hasMissingParent = false;
  nodes.forEach((node, index) => {
    if (!Object.hasOwn(node, "parent_id")) return;
    if (!indexById.has(node.parent_id)) {
      hasMissingParent = true;
      errors.push(
        `$.definition.nodes[${index}].parent_id: unknown parent id "${node.parent_id}"`,
      );
    }
  });

  if (hasMissingParent) return errors;

  const cycle = findCycle(nodes, indexById);
  if (cycle !== null) {
    const firstId = cycle[0];
    errors.push(
      `$.definition.nodes[${indexById.get(firstId)}].parent_id: cycle detected (${cycle.join(" -> ")})`,
    );
    return errors;
  }

  nodes.forEach((node, index) => {
    if (!Object.hasOwn(node, "parent_id")) {
      if (node.level !== 0) {
        errors.push(
          `$.definition.nodes[${index}].level: root "${node.id}" must have level 0`,
        );
      }
      return;
    }

    const parent = nodes[indexById.get(node.parent_id)];
    const expectedLevel = parent.level + 1;
    if (node.level !== expectedLevel) {
      errors.push(
        `$.definition.nodes[${index}].level: expected ${expectedLevel} (parent "${parent.id}" has level ${parent.level}), got ${node.level}`,
      );
    }
  });

  return errors;
}

function intentErrors(codes) {
  if (!Array.isArray(codes)) return [];
  if (codes.length === 0) {
    return ["$.definition.codes: expected at least 1 code"];
  }

  const structurallyValid = codes.every(
    (entry) =>
      isPlainObject(entry) &&
      typeof entry.code === "string" &&
      entry.code.length > 0 &&
      typeof entry.label === "string",
  );
  if (!structurallyValid) return [];

  const errors = [];
  const seen = new Set();
  codes.forEach((entry, index) => {
    if (seen.has(entry.code)) {
      errors.push(
        `$.definition.codes[${index}].code: duplicate intent code "${entry.code}"`,
      );
    } else {
      seen.add(entry.code);
    }
  });

  return errors;
}

// `unknown` is deliberately absent from the numeric frequency taxonomy: the
// only numeric buckets are head, torso, and tail. An unknown frequency is
// represented by omitting the bucket; the context envelope and query-set
// contracts carry `unknown` as a separate `frequency_bucket` value.
function frequencyErrors(buckets) {
  if (!Array.isArray(buckets)) return [];
  if (buckets.length === 0) {
    return ["$.definition.buckets: expected at least 1 bucket"];
  }

  const structurallyValid = buckets.every(
    (entry) =>
      isPlainObject(entry) &&
      typeof entry.bucket === "string" &&
      typeof entry.min_share === "number" &&
      typeof entry.max_share === "number",
  );
  if (!structurallyValid) return [];

  const errors = [];
  const seen = new Set();
  let rangesValid = true;

  buckets.forEach((entry, index) => {
    if (seen.has(entry.bucket)) {
      errors.push(
        `$.definition.buckets[${index}].bucket: duplicate bucket "${entry.bucket}"`,
      );
    } else {
      seen.add(entry.bucket);
    }

    if (!(entry.min_share < entry.max_share)) {
      rangesValid = false;
      errors.push(
        `$.definition.buckets[${index}].min_share: expected min_share < max_share, got ${entry.min_share} >= ${entry.max_share}`,
      );
    }
  });

  if (!rangesValid) return errors;

  const sorted = buckets
    .map((entry, index) => ({ entry, index }))
    .sort((left, right) => left.entry.min_share - right.entry.min_share);

  const first = sorted[0];
  if (first.entry.min_share > FREQUENCY_TOLERANCE) {
    errors.push(
      `$.definition.buckets[${first.index}].min_share: coverage must start at 0, got ${first.entry.min_share}`,
    );
  }

  const last = sorted[sorted.length - 1];
  if (last.entry.max_share < 1 - FREQUENCY_TOLERANCE) {
    errors.push(
      `$.definition.buckets[${last.index}].max_share: coverage must end at 1, got ${last.entry.max_share}`,
    );
  }

  for (let index = 1; index < sorted.length; index += 1) {
    const previous = sorted[index - 1];
    const current = sorted[index];
    const difference = current.entry.min_share - previous.entry.max_share;

    if (difference > FREQUENCY_TOLERANCE) {
      errors.push(
        `$.definition.buckets[${current.index}].min_share: coverage gap between ${previous.entry.max_share} and ${current.entry.min_share}`,
      );
    } else if (difference < -FREQUENCY_TOLERANCE) {
      errors.push(
        `$.definition.buckets[${current.index}].min_share: coverage overlap between ${previous.entry.max_share} and ${current.entry.min_share}`,
      );
    }
  }

  return errors;
}

function semanticTaxonomyErrors(value) {
  if (!isPlainObject(value)) return [];

  const expectedProperty = DEFINITION_PROPERTY_BY_KIND[value.kind];
  if (expectedProperty === undefined || !isPlainObject(value.definition)) {
    return [];
  }

  const errors = [];
  for (const property of DEFINITION_PROPERTIES) {
    const present = Object.hasOwn(value.definition, property);
    if (property === expectedProperty) {
      if (!present) {
        errors.push(
          `$.definition.${property}: required for kind "${value.kind}"`,
        );
      }
    } else if (present) {
      errors.push(
        `$.definition.${property}: unexpected property for kind "${value.kind}"`,
      );
    }
  }

  if (!Object.hasOwn(value.definition, expectedProperty)) return errors;

  const definitionValue = value.definition[expectedProperty];
  if (value.kind === "category") {
    errors.push(...categoryErrors(definitionValue));
  } else if (value.kind === "intent") {
    errors.push(...intentErrors(definitionValue));
  } else {
    errors.push(...frequencyErrors(definitionValue));
  }

  return errors;
}

export function validateDimension(value) {
  return validate(dimensionSchema, value);
}

export function validateTaxonomy(value) {
  const result = validate(taxonomySchema, value);
  const errors = result.ok ? [] : result.errors.slice();
  errors.push(...semanticTaxonomyErrors(value));
  return errors.length === 0 ? { ok: true } : { ok: false, errors };
}
