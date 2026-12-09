const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function childPath(path, key) {
  return IDENTIFIER.test(key)
    ? `${path}.${key}`
    : `${path}[${JSON.stringify(key)}]`;
}

function matchesType(type, value) {
  if (type === "integer") return Number.isInteger(value);
  if (type === "number") return typeof value === "number";
  if (type === "object") return isPlainObject(value);
  if (type === "array") return Array.isArray(value);
  if (type === "null") return value === null;
  return typeof value === type;
}

function canonicalJson(value) {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (isPlainObject(value)) {
    const entries = Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value);
}

function check(schema, value, path, errors) {
  if (!isPlainObject(schema)) return;

  if (schema.type !== undefined && !matchesType(schema.type, value)) {
    errors.push(`${path}: expected ${schema.type}`);
  }

  if ("const" in schema && canonicalJson(value) !== canonicalJson(schema.const)) {
    errors.push(`${path}: expected ${canonicalJson(schema.const)}`);
  }

  if (
    Array.isArray(schema.enum) &&
    !schema.enum.some((option) => canonicalJson(option) === canonicalJson(value))
  ) {
    errors.push(
      `${path}: expected one of ${schema.enum.map(canonicalJson).join(", ")}`,
    );
  }

  if (typeof value === "string") {
    const length = [...value].length;
    if (typeof schema.minLength === "number" && length < schema.minLength) {
      errors.push(
        `${path}: expected at least ${schema.minLength} character(s)`,
      );
    }
    if (typeof schema.maxLength === "number" && length > schema.maxLength) {
      errors.push(
        `${path}: expected at most ${schema.maxLength} character(s)`,
      );
    }
    if (
      typeof schema.pattern === "string" &&
      !new RegExp(schema.pattern).test(value)
    ) {
      errors.push(`${path}: expected to match pattern ${schema.pattern}`);
    }
  }

  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      errors.push(`${path}: expected at least ${schema.minimum}`);
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      errors.push(`${path}: expected at most ${schema.maximum}`);
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      errors.push(`${path}: expected at least ${schema.minItems} item(s)`);
    }
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
      errors.push(`${path}: expected at most ${schema.maxItems} item(s)`);
    }
    if (schema.uniqueItems === true) {
      const seen = new Set();
      value.forEach((item, index) => {
        const canonical = canonicalJson(item);
        if (seen.has(canonical)) {
          errors.push(`${path}[${index}]: duplicate item`);
        } else {
          seen.add(canonical);
        }
      });
    }
    if (isPlainObject(schema.items)) {
      value.forEach((item, index) => {
        check(schema.items, item, `${path}[${index}]`, errors);
      });
    }
  }

  if (isPlainObject(value)) {
    if (Array.isArray(schema.required)) {
      for (const key of schema.required) {
        if (!Object.hasOwn(value, key)) {
          errors.push(`${childPath(path, key)}: required property missing`);
        }
      }
    }

    const properties = isPlainObject(schema.properties)
      ? schema.properties
      : {};
    for (const [key, propertySchema] of Object.entries(properties)) {
      if (Object.hasOwn(value, key)) {
        check(propertySchema, value[key], childPath(path, key), errors);
      }
    }

    for (const key of Object.keys(value)) {
      if (Object.hasOwn(properties, key)) continue;
      const extra = childPath(path, key);
      if (schema.additionalProperties === false) {
        errors.push(`${extra}: unexpected property`);
      } else if (isPlainObject(schema.additionalProperties)) {
        check(schema.additionalProperties, value[key], extra, errors);
      }
    }
  }
}

export function validate(schema, value, path = "$") {
  const errors = [];
  check(schema, value, path, errors);
  return errors.length === 0 ? { ok: true } : { ok: false, errors };
}

export function assertValid(schema, value) {
  const result = validate(schema, value);
  if (!result.ok) {
    throw new Error(`validation failed:\n${result.errors.join("\n")}`);
  }
}
