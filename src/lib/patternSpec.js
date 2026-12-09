import { loadFeatureCatalog } from "./interpreterPrompt.js";

// Fig. 11 typed forms (schema version 1.0). Keys with ? are optional.
// Source = "user" | "api" (Human | AI); Num = finite number.
// NumericOp = "=" | "<" | "<=" | ">" | ">="; source uses only "=".
// BlockRef = {offset: integer} | {anchor_id: id}; offsets are zero-based.
// FeatureRef = BlockRef & {feature_id?: id} (defaults to the constraint feature).
// Predicate = {feature_id: id, operator: NumericOp, value: Num | Source}.
// Anchor.selector = "first-matching" | "last-matching" | "first-matching-after";
// after is null except for the last form, which requires an earlier anchor ID.
// Anchor.offset? is stored after binding. Gap objects use Fig. 11 fields as written.
// Attribute.scope = BlockRef | {window: true, source?: Source}.
// Attribute.expected = {value: Num | Source} | {operator: NumericOp, value: Num | Source}
//                    | {trend: "increasing" | "decreasing"} | {sequence: true} (window source order only).
// Constraint left / right by type:
//   source:           BlockRef / {value: Source}
//                     or {sequence: true} / {reference: true, sources?: Source[]}.
//   scalar:           BlockRef / {value: Num}.
//   pairwise:         BlockRef / FeatureRef.
//   ratio:            {numerator: BlockRef, denominator: FeatureRef} / {value: Num, alternatives?: Num[]}.
//   trend:            {source: Source} / {value: 0}, using "<" or ">".
//   count:            {predicate: Predicate} / {value: nonnegative safe integer}.
//   aggregate:        Aggregate / {value: Num} or (Aggregate & {feature_id?: id}).
//   session-position: {offset: 0} or {anchor_id: id} / {value: Num in [0,1]}.
// Aggregate = {aggregate: "min" | "max" | "mean" | "sum", source?: Source}.
// Provenance = "user-description" | "reference-example" | "system-default" | "analyst-confirmed".
// Catalog entries supply id, level ("block"), value_type ("source" or "number"), unit, role,
// and operations (a map from constraint type to allowed operators).

// Absolute tolerance in the compared units. Strict comparisons exclude the equality band;
// inclusive comparisons include it. This does not relax the ratio denominator's R > 0 rule.
const EPSILON = 1e-9;
const operators = ["=", "<", "<=", ">", ">="];
const provenance = ["user-description", "reference-example", "system-default", "analyst-confirmed"];
const anchorSelectors = ["first-matching", "last-matching", "first-matching-after"];
const reducers = ["min", "max", "mean", "sum"];
const axes = ["time", "progress"];
const types = ["source", "scalar", "pairwise", "ratio", "trend", "count", "aggregate", "session-position"];

const owns = (object, key) => Object.hasOwn(object, key);
const record = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const text = (value) => typeof value === "string" && value.trim().length > 0;
const source = (value) => value === "user" || value === "api";
const finite = Number.isFinite;
const natural = (value) => Number.isSafeInteger(value) && value >= 0;
const featureEntry = (catalog, id) => Array.isArray(catalog) ? catalog.find((entry) => entry?.id === id) : undefined;

const eventSpanError = "the events and the blocks required between them need more than max_blocks blocks";

export function specSearchValidationMessage(error, span, referenceLength) {
  const match = typeof error?.message === "string" && error.message.match(new RegExp(String.raw`span: ${eventSpanError} \(minimum: (\d+)\)`));
  if (!match) return "Pattern search failed. Please check the console for details.";
  const n = Number(match[1]);
  const hint = span.min_blocks === span.max_blocks && n <= referenceLength + 1
    ? " Turn on Allow nearby lengths." : " Choose a longer selection.";
  return `These events and the blocks between them need at least ${n} blocks.${hint}`;
}

const trueFlag = (value, key) => record(value) && owns(value, key) && value[key] === true && Object.keys(value).length === 1;
export const isSourceOrderAttribute = (attr) => attr?.feature_id === "source" &&
  trueFlag(attr.scope, "window") && trueFlag(attr.expected, "sequence");

/** @param {any} spec @param {any[]} [catalog] */
export function dropConstraintOnlyAttributes(spec, catalog = loadFeatureCatalog(undefined).catalog) {
  const labels = new Map(catalog.filter(({ role }) => role === "constraint-only").map(({ id, label }) => [id, label]));
  const dropped = Array.isArray(spec?.attributes)
    ? spec.attributes.filter((attr) => labels.has(attr?.feature_id) && !isSourceOrderAttribute(attr)) : [];
  if (!dropped.length) return { spec, dropped };
  const ids = new Set(dropped.map(({ id }) => id));
  const notes = [...new Set(dropped.map(({ feature_id }) => `${labels.get(feature_id)} is used only as a filter.`))];
  return { dropped, spec: { ...spec,
    attributes: spec.attributes.filter((attr) => !dropped.includes(attr)),
    explanations: Array.isArray(spec.explanations)
      ? spec.explanations.filter((entry) => !ids.has(entry?.target_id)) : spec.explanations,
    assumptions: Array.isArray(spec.assumptions)
      ? [...spec.assumptions, ...notes.filter((note) => !spec.assumptions.includes(note))] : spec.assumptions,
  } };
}

/** @param {any} span */
export function minimumSpanBlocks(span) {
  const anchors = Array.isArray(span?.anchors) ? span.anchors : [];
  const indexById = new Map(anchors.map((anchor, index) => [anchor?.id, index]));
  const incoming = Array.from({ length: anchors.length }, () => []);
  for (const gap of Array.isArray(span?.gaps) ? span.gaps : []) {
    const left = indexById.get(gap?.left);
    const right = indexById.get(gap?.right);
    if (left !== undefined && right !== undefined && left < right && natural(gap?.min_blocks)) {
      incoming[right].push([left, gap.min_blocks]);
    }
  }
  const positions = [];
  for (const edges of incoming) {
    positions.push(edges.reduce((pos, [left, min]) => Math.max(pos, positions[left] + min + 1),
      (positions.at(-1) ?? -1) + 1));
  }
  return (positions.at(-1) ?? -1) + 1;
}

/** @param {any} spec @param {number} n @param {boolean} allow */
export function setNearbyLengths(spec, n, allow) {
  const maxBlocks = allow ? n + 1 : n;
  const minimum = minimumSpanBlocks(spec?.span);
  let minBlocks = allow ? Math.max(1, n - 1) : n;
  if (minimum <= maxBlocks) minBlocks = Math.max(minBlocks, minimum);
  const span = { ...spec.span, min_blocks: minBlocks, max_blocks: maxBlocks };
  if (!allow) return { ...spec, span };
  const locks = new Set(spec.constraints.filter(({ type, left }) => type === "source" && left.sequence === true)
    .map(({ id }) => id));
  if (!locks.size) return { ...spec, span };
  const attributes = [...spec.attributes];
  if (!attributes.some(isSourceOrderAttribute)) {
    const ids = new Set([...spec.span.anchors, ...spec.constraints, ...attributes].map(({ id }) => id));
    let id = "source_order";
    for (let i = 2; ids.has(id); i++) id = `source_order_${i}`;
    attributes.push({ id, feature_id: "source", scope: { window: true }, expected: { sequence: true },
      priority: "secondary", provenance: "analyst-confirmed" });
  }
  return { ...spec, span, attributes,
    constraints: spec.constraints.filter(({ id }) => !locks.has(id)),
    explanations: spec.explanations.filter(({ target_id }) => !locks.has(target_id)),
  };
}

// Check once before binding/evaluation. Errors are annotated with the JSON field path.
/** @param {any} spec @param {{catalog?: object[], referenceLength?: number}} [options] */
export function validateSpec(spec, { catalog, referenceLength } = {}) {
  const errors = [];
  const ids = new Set();
  const anchors = new Map();
  const targets = new Set();
  const fail = (path, message) => errors.push(`${path}: ${message}`);
  const result = () => ({ ok: errors.length === 0, errors });

  function shape(value, path, required, optional = []) {
    if (!record(value)) {
      fail(path, "expected an object");
      return false;
    }
    for (const key of required) {
      if (!owns(value, key)) fail(`${path}.${key}`, "required field");
    }
    for (const key of Object.keys(value)) {
      if (!required.includes(key) && !optional.includes(key)) fail(`${path}.${key}`, "unknown field");
    }
    return true;
  }

  function list(items, path, visit) {
    if (!Array.isArray(items)) {
      fail(path, "expected an array");
      return;
    }
    for (let i = 0; i < items.length; i++) visit(items[i], `${path}[${i}]`, i);
  }

  function unique(id, path) {
    if (!text(id)) fail(path, "expected a nonblank ID");
    else if (ids.has(id)) fail(path, `duplicate ID ${id}`);
    else {
      ids.add(id);
      return true;
    }
    return false;
  }

  function offset(value, path) {
    if (!natural(value) || !(value < referenceLength)) fail(path, "offset outside reference window");
  }

  function feature(id, path, { type = undefined, operator = undefined, valueType = undefined, attribute = false } = {}) {
    const entry = text(id) ? featureEntry(catalog, id) : undefined;
    if (!entry) {
      fail(path, "unknown catalog feature");
      return;
    }
    if (entry.role === "outcome") fail(path, "outcome features cannot be used in a search");
    if (attribute && entry.role === "constraint-only") fail(path, "feature is constraint-only");
    if (entry.level !== "block") fail(path, "feature must be block-level");
    if (entry.value_type !== "number" && entry.value_type !== "source") fail(path, "unsupported feature value type");
    if (valueType && entry.value_type !== valueType) fail(path, `expected a ${valueType} feature`);
    if (type) {
      const supported = entry.operations?.[type];
      if (!Array.isArray(supported) || !supported.includes(operator)) fail(path, `feature does not support ${type} ${operator}`);
    }
    return entry;
  }

  function sourceFilter(value, path) {
    if (!source(value)) fail(path, "expected user or api");
    feature("source", path, { type: "source", operator: "=", valueType: "source" });
  }

  function literal(value, path, valueType) {
    if (valueType === "source" ? !source(value) : !finite(value)) {
      fail(path, valueType === "source" ? "expected user or api" : "expected a finite number");
    }
  }

  function comparison(operator, path, valueType) {
    if (!operators.includes(operator) || (valueType === "source" && operator !== "=")) {
      fail(path, "unsupported comparison operator");
    }
  }

  function blockRef(value, path, withFeature = false) {
    const byOffset = record(value) && owns(value, "offset");
    if (!shape(value, path, [byOffset ? "offset" : "anchor_id"], withFeature ? ["feature_id"] : [])) return;
    if (byOffset) offset(value.offset, `${path}.offset`);
    else if (!anchors.has(value.anchor_id)) fail(`${path}.anchor_id`, "unknown anchor");
  }

  function predicate(value, path, expectedFeature = undefined) {
    if (!shape(value, path, ["feature_id", "operator", "value"])) return;
    if (expectedFeature !== undefined && value.feature_id !== expectedFeature) {
      fail(`${path}.feature_id`, "must match the count feature");
    }
    const valueType = featureEntry(catalog, value.feature_id)?.value_type;
    feature(value.feature_id, `${path}.feature_id`, {
      type: valueType === "source" ? "source" : "scalar", operator: value.operator,
    });
    comparison(value.operator, `${path}.operator`, valueType);
    literal(value.value, `${path}.value`, valueType);
  }

  function compatible(left, selector, constraint, path) {
    if (!record(selector) || !owns(selector, "feature_id")) return;
    const right = feature(selector.feature_id, `${path}.feature_id`, {
      type: constraint.type, operator: constraint.operator, valueType: "number",
    });
    if (left && right && left.id !== right.id && (!text(left.unit) || left.unit !== right.unit)) {
      fail(`${path}.feature_id`, "comparison requires matching catalog units");
    }
  }

  function aggregate(value, path, withFeature = false) {
    if (!shape(value, path, ["aggregate"], withFeature ? ["source", "feature_id"] : ["source"])) return;
    if (!reducers.includes(value.aggregate)) fail(`${path}.aggregate`, "expected min, max, mean or sum");
    if (owns(value, "source")) sourceFilter(value.source, `${path}.source`);
  }

  function numberValue(value, path, optional = []) {
    if (shape(value, path, ["value"], optional)) literal(value.value, `${path}.value`, "number");
  }

  if (!natural(referenceLength) || referenceLength === 0) fail("referenceLength", "expected a positive safe integer");
  if (!Array.isArray(catalog)) fail("catalog", "expected an array");
  if (!shape(spec, "spec", ["schema_version", "span", "attributes", "constraints", "assumptions", "unresolved", "explanations"])) return result();
  if (spec.schema_version !== "1.0") fail("schema_version", 'expected "1.0"');

  if (shape(spec.span, "span", ["min_blocks", "max_blocks", "anchors", "gaps"])) {
    for (const key of ["min_blocks", "max_blocks"]) {
      if (!natural(spec.span[key]) || spec.span[key] === 0) fail(`span.${key}`, "expected a positive safe integer");
    }
    if (spec.span.min_blocks > spec.span.max_blocks) fail("span", "minimum span cannot exceed maximum");
    const incoming = Array.from({ length: Array.isArray(spec.span.anchors) ? spec.span.anchors.length : 0 }, () => []);
    let lastOffset = -1;
    list(spec.span.anchors, "span.anchors", (anchor, path, index) => {
      if (!shape(anchor, path, ["id", "selector", "after", "predicate"], ["offset"])) return;
      if (!anchorSelectors.includes(anchor.selector)) fail(`${path}.selector`, "unknown anchor selector");
      if (anchor.selector === "first-matching-after") {
        if (!anchors.has(anchor.after)) fail(`${path}.after`, "must name a preceding anchor");
      } else if (anchor.after !== null) fail(`${path}.after`, "must be null for this selector");
      if (owns(anchor, "offset")) {
        offset(anchor.offset, `${path}.offset`);
        if (natural(anchor.offset)) {
          if (anchor.offset <= lastOffset) fail(`${path}.offset`, "bound anchors must be in increasing order");
          lastOffset = anchor.offset;
        }
      }
      if (unique(anchor.id, `${path}.id`)) anchors.set(anchor.id, index);
      predicate(anchor.predicate, `${path}.predicate`);
    });
    list(spec.span.gaps, "span.gaps", (gap, path) => {
      if (!shape(gap, path, ["left", "right", "min_blocks", "max_blocks", "constrain_intermediate"])) return;
      for (const key of ["left", "right"]) {
        if (!anchors.has(gap[key])) fail(`${path}.${key}`, "unknown anchor");
      }
      if (anchors.get(gap.left) >= anchors.get(gap.right)) fail(path, "left anchor must precede right anchor");
      for (const key of ["min_blocks", "max_blocks"]) {
        if (!natural(gap[key])) fail(`${path}.${key}`, "expected a nonnegative safe integer");
      }
      const left = anchors.get(gap.left), right = anchors.get(gap.right);
      if (natural(gap.min_blocks) && left < right) incoming[right].push([left, gap.min_blocks]);
      if (natural(gap.min_blocks) && natural(gap.max_blocks) && gap.min_blocks > gap.max_blocks) fail(path, "minimum gap cannot exceed maximum");
      if (typeof gap.constrain_intermediate !== "boolean") fail(`${path}.constrain_intermediate`, "expected a boolean");
    });
    // Each anchor follows its predecessor and any earlier anchors linked by gaps.
    const positions = [];
    for (const edges of incoming) positions.push(edges.reduce((pos, [left, min]) => Math.max(pos, positions[left] + min + 1),
      (positions.at(-1) ?? -1) + 1));
    const minimum = (positions.at(-1) ?? -1) + 1;
    if (natural(spec.span.max_blocks) && minimum > spec.span.max_blocks) {
      fail("span", `${eventSpanError} (minimum: ${minimum})`);
    } else if (natural(spec.span.min_blocks) && spec.span.min_blocks > 0 && spec.span.min_blocks < minimum) {
      const originalMin = spec.span.min_blocks;
      spec.span.min_blocks = minimum;
      const note = `Minimum span length adjusted from ${originalMin} to ${minimum} blocks to fit required events.`;
      if (Array.isArray(spec.assumptions) && !spec.assumptions.includes(note)) {
        spec.assumptions.push(note);
      }
    }
  }

  list(spec.attributes, "attributes", (entry, path) => {
    if (!shape(entry, path, ["id", "feature_id", "scope", "expected", "priority", "provenance"])) return;
    if (unique(entry.id, `${path}.id`)) targets.add(entry.id);
    const sourceOrder = isSourceOrderAttribute(entry);
    const valueType = feature(entry.feature_id, `${path}.feature_id`, {
      attribute: !sourceOrder, valueType: sourceOrder ? "source" : undefined,
    })?.value_type;
    if (!provenance.includes(entry.provenance)) fail(`${path}.provenance`, "invalid provenance");
    if (!["primary", "secondary"].includes(entry.priority)) fail(`${path}.priority`, "expected primary or secondary");
    if (entry.feature_id === "source") {
      if (!sourceOrder) fail(`${path}.expected`, "source ranking requires scope {window: true} and expected {sequence: true}");
      return;
    }
    const { scope, expected } = entry;
    if (record(scope) && owns(scope, "window")) {
      shape(scope, `${path}.scope`, ["window"], ["source"]);
      if (scope.window !== true) fail(`${path}.scope.window`, "expected true");
      if (owns(scope, "source")) sourceFilter(scope.source, `${path}.scope.source`);
    } else blockRef(scope, `${path}.scope`);
    if (record(expected) && owns(expected, "trend")) {
      shape(expected, `${path}.expected`, ["trend"]);
      if (!["increasing", "decreasing"].includes(expected.trend)) fail(`${path}.expected.trend`, "expected increasing or decreasing");
      feature(entry.feature_id, `${path}.expected`, {
        type: "trend", operator: expected.trend === "increasing" ? ">" : "<", valueType: "number",
      });
    } else if (record(expected) && owns(expected, "operator")) {
      shape(expected, `${path}.expected`, ["operator", "value"]);
      feature(entry.feature_id, `${path}.expected`, {
        type: valueType === "source" ? "source" : "scalar", operator: expected.operator,
      });
      comparison(expected.operator, `${path}.expected.operator`, valueType);
      literal(expected.value, `${path}.expected.value`, valueType);
    } else if (shape(expected, `${path}.expected`, ["value"])) {
      literal(expected.value, `${path}.expected.value`, valueType);
    }
  });

  list(spec.constraints, "constraints", (constraint, path) => {
    if (!shape(constraint, path, ["id", "type", "feature_id", "left", "operator", "right", "provenance"])) return;
    if (unique(constraint.id, `${path}.id`)) targets.add(constraint.id);
    if (!provenance.includes(constraint.provenance)) fail(`${path}.provenance`, "invalid provenance");
    const { type, feature_id: id, left, operator, right } = constraint;
    if (!types.includes(type)) {
      fail(`${path}.type`, "unsupported constraint type");
      return;
    }
    const a = `${path}.left`;
    const b = `${path}.right`;
    const entry = feature(id, `${path}.feature_id`, {
      type, operator, valueType: type === "source" ? "source" : type === "count" ? undefined : "number",
    });
    comparison(operator, `${path}.operator`, type === "source" ? "source" : "number");
    switch (type) {
      case "source":
        if (id !== "source") fail(`${path}.feature_id`, "must be source");
        if (record(left) && owns(left, "sequence")) {
          shape(left, a, ["sequence"]);
          if (left.sequence !== true) fail(`${a}.sequence`, "expected true");
          if (spec.span?.min_blocks !== referenceLength || spec.span?.max_blocks !== referenceLength) {
            fail("span", "a full source order needs a fixed length");
          }
          if (shape(right, b, ["reference"], ["sources"])) {
            if (right.reference !== true) fail(`${b}.reference`, "expected true");
            if (owns(right, "sources")) {
              if (right.sources?.length !== referenceLength) fail(`${b}.sources`, "expected one source per reference block");
              list(right.sources, `${b}.sources`, (value, field) => literal(value, field, "source"));
            }
          }
        } else {
          blockRef(left, a);
          if (shape(right, b, ["value"])) literal(right.value, `${b}.value`, "source");
        }
        break;
      case "scalar":
        blockRef(left, a);
        numberValue(right, b);
        break;
      case "pairwise":
        blockRef(left, a);
        blockRef(right, b, true);
        compatible(entry, right, constraint, b);
        break;
      case "ratio":
        if (shape(left, a, ["numerator", "denominator"])) {
          blockRef(left.numerator, `${a}.numerator`);
          blockRef(left.denominator, `${a}.denominator`, true);
          compatible(entry, left.denominator, constraint, `${a}.denominator`);
        }
        numberValue(right, b, ["alternatives"]);
        if (record(right) && owns(right, "alternatives")) list(right.alternatives, `${b}.alternatives`, (value, field) => literal(value, field, "number"));
        break;
      case "trend":
        if (shape(left, a, ["source"])) sourceFilter(left.source, `${a}.source`);
        if (shape(right, b, ["value"]) && right.value !== 0) fail(`${b}.value`, "trend compares slope with zero");
        if (operator !== "<" && operator !== ">") fail(`${path}.operator`, "trend requires < or >");
        break;
      case "count":
        if (shape(left, a, ["predicate"])) predicate(left.predicate, `${a}.predicate`, id);
        if (shape(right, b, ["value"]) && !natural(right.value)) fail(`${b}.value`, "expected a nonnegative safe integer");
        break;
      case "aggregate":
        aggregate(left, a);
        if (record(right) && owns(right, "aggregate")) {
          aggregate(right, b, true);
          compatible(entry, right, constraint, b);
        } else numberValue(right, b);
        break;
      case "session-position":
        if (!axes.includes(id)) fail(`${path}.feature_id`, "expected time or progress");
        blockRef(left, a);
        if (record(left) && owns(left, "offset") && left.offset !== 0) fail(`${a}.offset`, "use window start (offset 0) or an anchor");
        if (shape(right, b, ["value"]) && (!finite(right.value) || right.value < 0 || right.value > 1)) {
          fail(`${b}.value`, "expected a number in [0,1]");
        }
        break;
    }
  });

  list(spec.assumptions, "assumptions", (value, path) => {
    if (!text(value)) fail(path, "expected nonblank text");
  });
  list(spec.unresolved, "unresolved", (value, path) => {
    if (!shape(value, path, ["term", "message"])) return;
    for (const key of ["term", "message"]) {
      if (!text(value[key])) fail(`${path}.${key}`, "expected nonblank text");
    }
  });
  list(spec.explanations, "explanations", (value, path) => {
    if (!shape(value, path, ["target_id", "text"])) return;
    if (!targets.has(value.target_id)) fail(`${path}.target_id`, "unknown constraint or attribute");
    if (!text(value.text)) fail(`${path}.text`, "expected nonblank text");
  });
  return result();
}

function blockValue(block, id) {
  if (!block) return undefined;
  if (id === "source") return source(block.source) ? block.source : undefined;
  if (axes.includes(id)) {
    const start = block[`start_${id}`];
    const end = block[`end_${id}`];
    const delta = finite(start) && finite(end) ? end - start : undefined;
    return finite(delta) ? delta : undefined;
  }
  const value = block[id === "semantic_change" ? "residual_vector_norm" : id];
  return finite(value) ? value : undefined;
}

// Merge consecutive blocks by the same writer: user, user, api -> user, api. Missing writer -> null.
export function turnOrder(blocks) {
  const turns = [];
  for (const block of blocks) {
    const value = blockValue(block, "source");
    if (value === undefined) return null;
    if (value !== turns.at(-1)) turns.push(value);
  }
  return turns;
}

// Peilin 2026-11-28: when the rules involve the writer, an extra block must be written by the same side as its
// neighbour, i.e. the merged turn order must equal the selection's. 2026-12-09: this also applies to a fixed
// length, so "Allow nearby lengths" changes only the length (otherwise AI, AI, AI could match AI, human, AI).
export function requiredTurnOrder(spec, referenceBlocks) {
  if (!spec) return null;
  const isSource = (predicate) => predicate?.feature_id === "source";
  const involvesWriter = spec.span.anchors.some(({ predicate }) => isSource(predicate)) ||
    spec.constraints.some(({ type, feature_id, left }) => type === "source" || feature_id === "source" ||
      isSource(left?.predicate)) ||
    spec.attributes.some(({ feature_id }) => feature_id === "source");
  return involvesWriter ? turnOrder(referenceBlocks ?? []) : null;
}

function compare(left, operator, right) {
  if (source(left) && source(right)) return operator === "=" && left === right;
  if (!finite(left) || !finite(right)) return false;
  const difference = left - right;
  switch (operator) {
    case "=": return Math.abs(difference) <= EPSILON;
    case "<": return difference < -EPSILON;
    case "<=": return difference <= EPSILON;
    case ">": return difference > EPSILON;
    case ">=": return difference >= -EPSILON;
    default: return false;
  }
}

// undefined is distinct from a known non-match (needed when counting).
function matches(block, predicate) {
  const actual = blockValue(block, predicate.feature_id);
  return actual === undefined ? undefined : compare(actual, predicate.operator, predicate.value);
}

const usableFeature = (catalog, id) => {
  const entry = featureEntry(catalog, id);
  return entry?.level === "block" && entry.role !== "outcome";
};

/** @param {any} spec @param {any[]} blocks @param {object[]} [catalog] */
export function findAnchors(spec, blocks, catalog) {
  const offsets = new Map();
  let previous = -1;
  for (const { id, selector, after, predicate } of spec.span.anchors) {
    if (catalog !== undefined && !usableFeature(catalog, predicate.feature_id)) return { failed: id };
    const last = selector === "last-matching";
    let offset = last ? blocks.length - 1 : selector === "first-matching-after" ? offsets.get(after) + 1 : 0;
    while (offset >= 0 && offset < blocks.length && !matches(blocks[offset], predicate)) offset += last ? -1 : 1;
    if (!(offset > previous && offset < blocks.length)) return { failed: id };
    previous = offset;
    offsets.set(id, offset);
  }
  return { offsets };
}

// The example binds anchors and source order, but need not satisfy the span or gaps.
export function bindAnchors(spec, referenceBlocks) {
  const reject = (error) => ({ ok: false, spec: null, errors: [error] });
  if (!Array.isArray(referenceBlocks)) return reject("referenceBlocks: expected an array");
  const { offsets, failed } = findAnchors(spec, referenceBlocks);
  if (!offsets) return reject(`anchor ${failed}: no matching reference block or anchors not in increasing order`);
  const anchors = spec.span.anchors.map((anchor) => ({ ...anchor, offset: offsets.get(anchor.id) }));
  let lockedSources;
  const constraints = [];
  for (const constraint of spec.constraints) {
    if (constraint.type === "source" && constraint.left.sequence) {
      lockedSources ??= Array.from(referenceBlocks, (block) => blockValue(block, "source"));
      if (lockedSources.includes(undefined)) return reject(`constraint ${constraint.id}: reference source is missing`);
      constraints.push({ ...constraint, right: { reference: true, sources: lockedSources } });
    } else constraints.push(constraint);
  }
  return { ok: true, spec: { ...spec, span: { ...spec.span, anchors }, constraints }, errors: [] };
}

function selectedValues(blocks, id, contributor) {
  const values = [];
  for (const block of blocks) {
    if (contributor !== undefined) {
      const actual = blockValue(block, "source");
      if (actual === undefined) return;
      if (actual !== contributor) continue;
    }
    const value = blockValue(block, id);
    if (value === undefined) return;
    values.push(value);
  }
  return values;
}

function slope(values) {
  if (!values || values.length < 2) return;
  const mid = (values.length - 1) / 2;
  let numerator = 0;
  let denominator = 0;
  // Centered indices sum to zero, so subtracting the mean of y is unnecessary.
  for (let i = 0; i < values.length; i++) {
    const x = i - mid;
    numerator += x * values[i];
    denominator += x ** 2;
  }
  return numerator / denominator;
}

function summarize(blocks, id, selector) {
  const values = selectedValues(blocks, selector.feature_id ?? id, selector.source);
  if (!values?.length) return;
  switch (selector.aggregate) {
    case "min": return values.reduce((a, b) => Math.min(a, b));
    case "max": return values.reduce((a, b) => Math.max(a, b));
    case "sum": return values.reduce((a, b) => a + b, 0);
    case "mean": return values.reduce((a, b) => a + b, 0) / values.length;
  }
}

function sessionPosition(block, id, bounds) {
  const value = block?.[`start_${id}`];
  if (!finite(value) || !finite(bounds?.start) || !finite(bounds?.end)) return;
  const range = bounds.end - bounds.start;
  if (!finite(range) || range <= 0 || value < bounds.start || value > bounds.end) return;
  return (value - bounds.start) / range;
}

// Evaluate the hard part of a validated, bound spec. The caller supplies the same catalog
// used to validate it and whole-session {start, end} for any used position axis.
/** @param {any} spec @param {any[]} windowBlocks
 * @param {{catalog?: object[], time?: {start: number, end: number}, progress?: {start: number, end: number}, turns?: string[] | null}} [sessionContext]
 */
export function evaluateSpec(spec, windowBlocks, sessionContext = {}) {
  const failed = [];
  const skipped = [];
  if (!Array.isArray(windowBlocks) || windowBlocks.length < spec.span.min_blocks ||
      windowBlocks.length > spec.span.max_blocks) return { pass: false, failed, anchors: {}, skipped };
  const { turns } = sessionContext;
  if (turns && turnOrder(windowBlocks)?.join() !== turns.join()) return { pass: false, failed: ["turn-order"], anchors: {}, skipped };

  const { catalog } = sessionContext;
  const { offsets, failed: anchorFailure } = findAnchors(spec, windowBlocks, catalog);
  if (!offsets) return { pass: false, failed: [anchorFailure], anchors: {}, skipped };
  const anchors = Object.fromEntries(offsets);
  const omit = new Set();
  if (spec.span.gaps.length) {
    const anchorIndices = new Set(offsets.values());
    for (const gap of spec.span.gaps) {
      const left = offsets.get(gap.left), right = offsets.get(gap.right);
      const count = right - left - 1;
      if (count < gap.min_blocks || count > gap.max_blocks) failed.push(`gap:${gap.left}-${gap.right}`);
      if (!gap.constrain_intermediate) {
        for (let i = left + 1; i < right; i++) if (!anchorIndices.has(i)) omit.add(i);
      }
    }
  }
  const included = omit.size ? windowBlocks.filter((_, i) => {
    if (!omit.has(i)) return true;
    skipped.push(i);
    return false;
  }) : windowBlocks;
  const usable = (id) => usableFeature(catalog, id);
  const block = (ref) => windowBlocks[ref.offset ?? offsets.get(ref.anchor_id)];
  const read = (id, ref) => {
    const feature = ref.feature_id ?? id;
    return usable(feature) ? blockValue(block(ref), feature) : undefined;
  };
  function passes(constraint) {
    const { type, feature_id: id, left, operator, right } = constraint;
    if (!usable(id)) return false;
    switch (type) {
      case "source":
        if (left.sequence) {
          return right.sources?.length === windowBlocks.length &&
            right.sources.every((expected, i) => source(expected) && blockValue(windowBlocks[i], id) === expected);
        }
        return compare(read(id, left), operator, right.value);
      case "scalar": return compare(read(id, left), operator, right.value);
      case "pairwise": return compare(read(id, left), operator, read(id, right));
      case "ratio": {
        const numerator = read(id, left.numerator);
        const denominator = read(id, left.denominator);
        return finite(numerator) && finite(denominator) && denominator > 0 &&
          compare(numerator / denominator, operator, right.value);
      }
      case "trend": return compare(slope(selectedValues(included, id, left.source)), operator, right.value);
      case "count": {
        let count = 0;
        for (const item of included) {
          const match = matches(item, left.predicate);
          if (match === undefined) return false;
          if (match) count++;
        }
        return compare(count, operator, right.value);
      }
      case "aggregate": {
        const rhs = right.aggregate
          ? usable(right.feature_id ?? id) ? summarize(included, id, right) : undefined
          : right.value;
        return compare(summarize(included, id, left), operator, rhs);
      }
      case "session-position": return compare(sessionPosition(block(left), id, sessionContext[id]), operator, right.value);
      default: return false;
    }
  }
  for (const constraint of spec.constraints) {
    if (!passes(constraint)) failed.push(constraint.id);
  }
  return { pass: failed.length === 0, failed, anchors, skipped };
}

export function bounds(blocks, axis) {
  let start = Infinity;
  let end = -Infinity;
  for (const block of blocks) {
    if (Number.isFinite(block[`start_${axis}`])) start = Math.min(start, block[`start_${axis}`]);
    if (Number.isFinite(block[`end_${axis}`])) end = Math.max(end, block[`end_${axis}`]);
  }
  return { start, end };
}

// Upper bounds before checking any predicates or allocating candidate block arrays.
export function estimateSpecSearchCost(sessionLengths, { min_blocks: min, max_blocks: max }) {
  let windows = 0, maxBlockCopies = 0;
  for (const length of sessionLengths) {
    const longest = Math.min(max, length);
    if (longest < min) continue;
    // Lengths form a series: length - min + 1 windows down to length - longest + 1.
    const count = (longest - min + 1) * (2 * length - min - longest + 2) / 2;
    windows += count;
    maxBlockCopies += count * longest;
  }
  return { windows, maxBlockCopies };
}

export function findSpecSegments(blocks, spec, sessionId, catalog, metadataMap = undefined) {
  const { min_blocks: min, max_blocks: max } = spec.span;
  const context = {
    catalog,
    time: bounds(blocks, "time"),
    progress: bounds(blocks, "progress"),
  };
  const matches = [];
  for (let start = 0; start + min <= blocks.length; start++) {
    if (blocks[start].residual_vector_norm === 0) continue;
    for (let len = min; len <= max && start + len <= blocks.length; len++) {
      const window = blocks.slice(start, start + len);
      const { pass, anchors: anchorOffsets } = evaluateSpec(spec, window, context);
      if (!pass) continue;
      const segmentId = `${sessionId}_${start}_${len}`;
      matches.push(window.map((block) => ({ ...block, id: sessionId, segmentId })));
      metadataMap?.set(segmentId, { segmentId, sessionId, start, len, anchorOffsets });
    }
  }
  return matches;
}

// Only these code-owned names can become identifiers. Other numeric fields use bound keys.
const sqlBlockFields = ["residual_vector_norm", "start_time", "end_time", "start_progress", "end_progress", "last_event_time", "score"];
const sqlFinite = (expr) => `${expr} BETWEEN -1.7976931348623157e308 AND 1.7976931348623157e308`;
const sqlDifferences = {
  "=": (d) => `ABS(${d}) <= ${EPSILON}`,
  "<": (d) => `${d} < -${EPSILON}`,
  "<=": (d) => `${d} <= ${EPSILON}`,
  ">": (d) => `${d} > ${EPSILON}`,
  ">=": (d) => `${d} >= -${EPSILON}`,
};

/** Compile a validated, bound spec. Numbered placeholders can be reused in subqueries. */
export function compileSpecSql(spec, catalog, { anchorOffsets = false, rowNumbers = false, turns = null } = {}) {
  const params = [];
  const bind = (value) => `?${params.push(value)}`;
  const { min_blocks, max_blocks, anchors, gaps } = spec.span;
  const min = bind(min_blocks), max = bind(max_blocks);
  const ctes = [`windows(sid, start, len, size) AS (
    SELECT b.sid, b.idx, ${min}, d.size FROM blocks b JOIN session_sizes d ON d.sid=b.sid
    WHERE b.idx+${min}<=d.size AND b.residual_vector_norm IS NOT 0
    UNION ALL
    SELECT sid, start, len+1, size FROM windows WHERE len<${max} AND start+len<size
  )`];
  const predicates = [];
  const anchorColumn = new Map(anchors.map(({ id }, i) => [id, `a${i}`]));
  const blockRange = "b.sid=w.sid AND b.idx>=w.start AND b.idx<w.start+w.len";
  let stage = "windows";

  function value(id) {
    if (id === "source") return "b.source";
    if (axes.includes(id)) {
      const delta = `(b.end_${id}-b.start_${id})`;
      return `(CASE WHEN ${sqlFinite(delta)} THEN ${delta} END)`;
    }
    if (id === "semantic_change") return "b.residual_vector_norm";
    if (sqlBlockFields.includes(id)) return `b.${id}`;
    return `(SELECT v.val FROM extra_values v WHERE v.sid=b.sid AND v.idx=b.idx AND v.key=${bind(`$.${id}`)})`;
  }

  function compareSql(left, op, right, isSource = false) {
    if (isSource) return op === "=" ? `(${left}=${right})` : "0";
    return owns(sqlDifferences, op) ? `(${sqlDifferences[op](`(${left}-${right})`)})` : "0";
  }

  function matchSql(predicate) {
    const { feature_id: id, operator, value: expected } = predicate;
    const actual = value(id);
    const isSource = id === "source";
    if (isSource !== source(expected)) return `(CASE WHEN ${actual} IS NOT NULL THEN 0 END)`;
    return compareSql(actual, operator, bind(expected), isSource);
  }

  function blockRef(ref, expr) {
    const index = ref.offset === undefined ? `w.${anchorColumn.get(ref.anchor_id)}` : `w.start+${bind(ref.offset)}`;
    return `(SELECT ${expr} FROM blocks b WHERE b.sid=w.sid AND b.idx=${index} AND b.idx<w.start+w.len)`;
  }

  function read(id, ref) {
    const feature = ref.feature_id ?? id;
    return usableFeature(catalog, feature) ? blockRef(ref, value(feature)) : "NULL";
  }

  anchors.forEach(({ selector, after, predicate }, i) => {
    const name = `anchor${i}`, column = `a${i}`;
    const last = selector === "last-matching";
    const afterNamed = selector === "first-matching-after" ? ` AND b.idx>w.${anchorColumn.get(after)}` : "";
    const match = catalog === undefined || usableFeature(catalog, predicate.feature_id) ? matchSql(predicate) : "0";
    ctes.push(`${name} AS MATERIALIZED (
      SELECT w.*, (SELECT b.idx FROM blocks b WHERE ${blockRange}${afterNamed} AND ${match}
        ORDER BY b.idx ${last ? "DESC" : "ASC"} LIMIT 1) AS ${column}
      FROM ${stage} w ${i ? `WHERE w.a${i - 1} ${i > 1 ? `> w.a${i - 2}` : "IS NOT NULL"}` : ""}
    )`);
    stage = name;
  });
  if (anchors.length) {
    const last = anchors.length - 1;
    predicates.push(`w.a${last} ${last ? `> w.a${last - 1}` : "IS NOT NULL"}`);
  }

  const skipped = [];
  for (const gap of gaps) {
    const left = `w.${anchorColumn.get(gap.left)}`, right = `w.${anchorColumn.get(gap.right)}`;
    predicates.push(`(${right}-${left}-1 BETWEEN ${bind(gap.min_blocks)} AND ${bind(gap.max_blocks)})`);
    if (!gap.constrain_intermediate) skipped.push(`(b.idx>${left} AND b.idx<${right})`);
  }
  const included = skipped.length
    ? `${blockRange} AND (b.idx IN (${[...anchorColumn.values()].map((a) => `w.${a}`).join(",")}) OR NOT (${skipped.join(" OR ")}))`
    : blockRange;

  function selection(id, contributor) {
    const expr = value(id);
    if (contributor === undefined) return { expr, where: included };
    const expected = bind(contributor);
    // Retain unknown contributors as NULL poison values, but exclude known noncontributors.
    return {
      expr: `(CASE WHEN b.source=${expected} THEN ${expr} END)`,
      where: `${included} AND (b.source=${expected} OR b.source IS NULL)`,
    };
  }

  function orderedReduction(expr, where, mode) {
    // Walk the block primary key, not a materialized selection scanned once per fold step.
    const trend = mode === "trend";
    const selectedCount = trend ? `(SELECT COUNT(*) FROM blocks b WHERE ${where})` : "0";
    const x = "(f.n-(f.m-1)/2.0)";
    const step = trend ? `${x}*${expr}` : expr;
    const denominator = trend ? `, f.den+CASE WHEN ${where} THEN ${x}*${x} ELSE 0 END` : "";
    const result = trend ? "total/den" : mode === "mean" ? "total/n" : "total";
    return `(WITH RECURSIVE fold(idx, n, m, total${trend ? ", den" : ""}) AS (
      SELECT w.start-1, 0, ${selectedCount}, 0.0${trend ? ", 0.0" : ""}
      UNION ALL
      SELECT b.idx, f.n+CASE WHEN ${where} THEN 1 ELSE 0 END, f.m,
        CASE WHEN ${where} THEN f.total+${step} ELSE f.total END${denominator}
      FROM fold f CROSS JOIN blocks b ON b.sid=w.sid AND b.idx=f.idx+1
      WHERE f.idx+1<w.start+w.len
    ) SELECT ${result} FROM fold WHERE idx=w.start+w.len-1 AND n>=${trend ? 2 : 1})`;
  }

  const prefixByFeature = new Map();
  const prefixJoins = [];
  function exactIntegerReduction(id, expr, mode, ordered) {
    // If every addend is a small integer, even the sum of absolute values fits in
    // JS's safe integer range. Prefix subtraction then gives the exact ordered fold.
    if (!prefixByFeature.has(id)) {
      const name = `prefix${prefixByFeature.size}`;
      prefixByFeature.set(id, name);
      ctes.push(`${name} AS MATERIALIZED (
        SELECT sid, idx, SUM(COALESCE(n,0)) OVER win AS total, COUNT(*) OVER win - COUNT(n) OVER win AS bad
        FROM (SELECT b.sid, b.idx, CASE WHEN ${expr}=CAST(${expr} AS INTEGER)
          AND ${expr} BETWEEN -(9007199254740991/d.size) AND 9007199254740991/d.size
          THEN CAST(${expr} AS INTEGER) END AS n FROM blocks b JOIN session_sizes d ON d.sid=b.sid)
        WINDOW win AS (PARTITION BY sid ORDER BY idx ROWS UNBOUNDED PRECEDING)
      )`);
      prefixJoins.push(`LEFT JOIN ${name} ${name}lo ON ${name}lo.sid=w.sid AND ${name}lo.idx=w.start-1`,
        `JOIN ${name} ${name}hi ON ${name}hi.sid=w.sid AND ${name}hi.idx=w.start+w.len-1`);
    }
    const name = prefixByFeature.get(id);
    const total = `((${name}hi.total-COALESCE(${name}lo.total,0))*1.0)`;
    return `(CASE WHEN ${name}hi.bad=COALESCE(${name}lo.bad,0)
      THEN ${mode === "mean" ? `${total}/w.len` : total} ELSE ${ordered} END)`;
  }

  function aggregate(id, selector) {
    const feature = selector.feature_id ?? id;
    if (!usableFeature(catalog, feature)) return "NULL";
    const { expr, where } = selection(feature, selector.source);
    const mode = selector.aggregate;
    if (mode === "min" || mode === "max") {
      const fn = mode === "min" ? "MIN" : "MAX";
      return `(SELECT CASE WHEN COUNT(${expr})=COUNT(*) THEN ${fn}(${expr}) END FROM blocks b WHERE ${where})`;
    }
    const ordered = orderedReduction(expr, where, mode);
    return skipped.length || selector.source !== undefined ? ordered : exactIntegerReduction(feature, expr, mode, ordered);
  }

  if (turns?.length) {
    // Two writers alternate, so the first writer plus the number of writer changes fixes the merged order.
    predicates.push(`(SELECT b.source FROM blocks b WHERE b.sid=w.sid AND b.idx=w.start)=${bind(turns[0])}
      AND NOT EXISTS (SELECT 1 FROM blocks b WHERE ${blockRange} AND (b.source IS NULL OR b.source NOT IN ('user','api')))
      AND (SELECT COUNT(*) FROM blocks b JOIN blocks p ON p.sid=b.sid AND p.idx=b.idx-1
        WHERE b.sid=w.sid AND b.idx>w.start AND b.idx<w.start+w.len AND b.source IS NOT p.source)=${bind(turns.length - 1)}`);
  }
  const positionAxes = new Set();
  for (const { type, feature_id: id, left, operator, right } of spec.constraints) {
    let lhs, rhs;
    if (!usableFeature(catalog, id)) { predicates.push("0"); continue; }
    switch (type) {
      case "source":
        if (left.sequence) {
          if (!right.sources) { predicates.push("0"); continue; }
          const expected = bind(JSON.stringify(right.sources));
          predicates.push(`w.len=json_array_length(${expected}) AND NOT EXISTS (
            SELECT 1 FROM json_each(${expected}) j JOIN blocks b ON b.sid=w.sid AND b.idx=w.start+j.key
            WHERE b.source IS NOT j.value)`);
          continue;
        }
        predicates.push(compareSql(read(id, left), operator, bind(right.value), true));
        continue;
      case "scalar": lhs = read(id, left); break;
      case "pairwise": lhs = read(id, left); rhs = read(id, right); break;
      case "ratio": {
        const numerator = read(id, left.numerator), denominator = read(id, left.denominator);
        lhs = `(CASE WHEN ${denominator}>0 THEN ${numerator}/${denominator} END)`;
        break;
      }
      case "trend": {
        const { expr, where } = selection(id, left.source);
        lhs = orderedReduction(expr, where, "trend");
        break;
      }
      case "count": {
        const match = matchSql(left.predicate);
        lhs = `(SELECT CASE WHEN COUNT(${match})=COUNT(*) THEN COALESCE(SUM(${match}),0) END
          FROM blocks b WHERE ${included})`;
        break;
      }
      case "aggregate":
        lhs = aggregate(id, left);
        if (right.aggregate) rhs = aggregate(id, right);
        break;
      case "session-position": {
        if (!axes.includes(id)) { predicates.push("0"); continue; }
        positionAxes.add(id);
        const start = blockRef(left, `b.start_${id}`);
        lhs = `(SELECT CASE WHEN ${sqlFinite("hi-lo")} AND hi>lo AND ${start} BETWEEN lo AND hi
          THEN (${start}-lo)/(hi-lo) END FROM position_${id} WHERE sid=w.sid)`;
        break;
      }
      default: predicates.push("0"); continue;
    }
    rhs ??= bind(right.value);
    // Only computed operands can overflow; the difference itself may be infinite in JS.
    if (["ratio", "trend", "aggregate"].includes(type)) {
      lhs = `(SELECT CASE WHEN ${sqlFinite("v")} THEN v END FROM (SELECT ${lhs} AS v LIMIT 1))`;
      if (type === "aggregate" && right.aggregate) {
        rhs = `(SELECT CASE WHEN ${sqlFinite("v")} THEN v END FROM (SELECT ${rhs} AS v LIMIT 1))`;
      }
    }
    predicates.push(compareSql(lhs, operator, rhs));
  }

  for (const axis of positionAxes) {
    ctes.push(`position_${axis} AS MATERIALIZED (
      SELECT sid, MIN(start_${axis}) AS lo, MAX(end_${axis}) AS hi FROM blocks GROUP BY sid
    )`);
  }
  const where = predicates.length ? `WHERE ${predicates.join(" AND ")}` : "";
  const extraColumns = anchorOffsets ? [...anchorColumn.values()].map((name) => `, w.${name}`).join("") : "";
  return {
    sql: `WITH RECURSIVE ${ctes.join(",\n")}
      SELECT d.id, w.start, w.len${extraColumns}${rowNumbers ? ", w.sid" : ""} FROM ${stage} w JOIN data d ON d.rowid=w.sid
      ${prefixJoins.join("\n")} ${where}
      ORDER BY w.sid, w.start, w.len`,
    params,
  };
}

export function buildSegmentTable(SQL, sessions) {
  if (typeof SQL?.Database !== "function") throw new Error("SQLite is not available");
  const db = new SQL.Database();
  const statements = [];
  function prepare(sql) {
    const stmt = db.prepare(sql);
    statements.push(stmt);
    return stmt;
  }
  let complete = false;
  try {
    db.run(`CREATE TABLE data (id TEXT, content TEXT);
      CREATE TABLE session_sizes (sid INTEGER PRIMARY KEY, size INTEGER);
      CREATE TABLE blocks (sid INTEGER, idx INTEGER, source TEXT, ${sqlBlockFields.map((id) => `${id} REAL`).join(", ")},
        PRIMARY KEY (sid, idx)) WITHOUT ROWID;
      CREATE TABLE extra_values (sid INTEGER, idx INTEGER, key TEXT, val REAL, PRIMARY KEY (sid, idx, key)) WITHOUT ROWID;
      BEGIN`);
    const session = prepare("INSERT INTO data VALUES (?,?)");
    const size = prepare("INSERT INTO session_sizes VALUES (?,?)");
    const block = prepare(`INSERT INTO blocks VALUES (?,?,?,${sqlBlockFields.map(() => "?").join(",")})`);
    const extra = prepare("INSERT INTO extra_values VALUES (?,?,?,?)");
    sessions.forEach(({ sessionId, blocks }, row) => {
      const sid = row + 1;
      session.run([sessionId, JSON.stringify(blocks)]);
      size.run([sid, blocks.length]);
      blocks.forEach((item, idx) => {
        block.run([sid, idx, source(item.source) ? item.source : null,
          ...sqlBlockFields.map((id) => finite(item[id]) ? item[id] : null)]);
        for (const id of Object.keys(item)) {
          if (finite(item[id]) && !sqlBlockFields.includes(id)) extra.run([sid, idx, `$.${id}`, item[id]]);
        }
      });
    });
    db.run("COMMIT");
    complete = true;
    return db;
  } finally {
    for (const stmt of statements) stmt.free();
    if (!complete) db.close();
  }
}

export function runSpecSql(db, spec, catalog, options = undefined) {
  const { sql, params } = compileSpecSql(spec, catalog, options);
  const stmt = db.prepare(sql);
  try {
    stmt.bind(params);
    const rows = [];
    while (stmt.step()) {
      const [sessionId, start, len, ...offsets] = stmt.get();
      const row = { sessionId, start, len };
      if (options?.rowNumbers) row.rowNumber = offsets.pop();
      if (options?.anchorOffsets) {
        row.anchorOffsets = Object.fromEntries(spec.span.anchors.map(({ id }, i) => [id, offsets[i] - start]));
      }
      rows.push(row);
    }
    return rows;
  } finally {
    stmt.free();
  }
}

// Display-only suppression; the input order is the stable ranking order.
/** @param {any[]} rankedWindows @param {{removedIds?: Set<string> | string[], spec?: any}} [options] */
export function mergeOverlappingWindows(rankedWindows, { removedIds, spec } = {}) {
  const removed = removedIds instanceof Set ? removedIds : new Set(removedIds);
  const remaining = rankedWindows.filter(({ segmentId }) => !removed.has(segmentId));
  if (spec?.span && spec.span.min_blocks === spec.span.max_blocks) return remaining;
  const startsBySession = new Map();
  for (const { sessionId, start } of remaining) {
    if (!startsBySession.has(sessionId)) startsBySession.set(sessionId, new Set());
    startsBySession.get(sessionId).add(start);
  }
  const bySession = new Map();
  for (const [id, candidateStarts] of startsBySession) {
    const starts = [...candidateStarts].sort((a, b) => a - b);
    const index = new Map(starts.map((start, i) => [start, i]));
    const size = 2 ** Math.ceil(Math.log2(starts.length));
    bySession.set(id, { starts, index, size, ends: new Float64Array(2 * size).fill(-Infinity) });
  }
  return remaining.filter(({ sessionId, start, len }) => {
    const { starts, index, size, ends } = bySession.get(sessionId);
    const end = start + len;
    // A subtree can overlap only if its earliest start and latest kept end straddle the query.
    function suppresses(node, lo, hi) {
      if (starts[lo] >= end || ends[node] <= start) return false;
      if (hi - lo === 1) {
        const otherStart = starts[lo], otherEnd = ends[node];
        return Math.min(end, otherEnd) - Math.max(start, otherStart) > Math.max(len, otherEnd - otherStart) / 2;
      }
      const mid = (lo + hi) / 2;
      return suppresses(node * 2, lo, mid) || suppresses(node * 2 + 1, mid, hi);
    }
    if (suppresses(1, 0, size)) return false;
    // Windows at the same start always suppress one another, so a leaf needs only one end.
    for (let node = size + index.get(start); node > 0 && ends[node] < end; node = Math.floor(node / 2)) ends[node] = end;
    return true;
  });
}

export const DEFAULT_SEGMENTATION = "human-ai-interaction";

/** @param {any} spec @param {any[]} catalog @param {{segmentation?: string | {saved?: string, current?: string}, currentSegmentation?: string}} [options] */
export function specCompatibility(spec, catalog, { segmentation, currentSegmentation } = {}) {
  if (!record(spec)) return { ok: false, problems: [{ feature_id: "spec", reason: "Specification is missing or invalid." }] };
  if (!Array.isArray(catalog)) return { ok: false, problems: [{ feature_id: "catalog", reason: "Target feature catalog is unavailable." }] };

  const problems = [];
  const seen = new Set();
  const addProblem = (feature_id, reason) => {
    const key = `${feature_id}::${reason}`;
    if (seen.has(key)) return;
    seen.add(key);
    problems.push({ feature_id, reason });
  };

  const segObj = typeof segmentation === "object" && segmentation !== null && !Array.isArray(segmentation) ? segmentation : null;
  const savedSeg = segObj ? segObj.saved : typeof segmentation === "string" ? segmentation : undefined;
  const targetSeg = (segObj ? segObj.current : undefined) ?? currentSegmentation ?? DEFAULT_SEGMENTATION;
  if (text(savedSeg) && text(targetSeg) && savedSeg !== targetSeg) {
    addProblem("segmentation", `Segmentation scheme "${savedSeg}" differs from current dataset "${targetSeg}".`);
  }

  function checkFeature(id, { type = undefined, operator = undefined, valueType = undefined, forAttribute = false, sourceOrder = false } = {}) {
    if (!text(id)) {
      addProblem(String(id ?? ""), "Missing feature identifier.");
      return null;
    }
    const entry = featureEntry(catalog, id);
    if (!entry) {
      addProblem(id, "Feature is missing from the target catalog.");
      return null;
    }
    if (entry.role === "outcome") {
      addProblem(id, "Outcome features cannot be used in a search.");
      return entry;
    }
    if (entry.level !== "block") {
      addProblem(id, "Feature must be block-level.");
      return entry;
    }
    if (forAttribute && !sourceOrder && entry.role === "constraint-only") {
      addProblem(id, "Feature role is constraint-only and cannot be used for ranking.");
    } else if (forAttribute && !sourceOrder && entry.role !== "descriptor") {
      addProblem(id, `Feature role "${entry.role}" cannot be used for ranking.`);
    }
    if (entry.value_type !== "number" && entry.value_type !== "source") {
      addProblem(id, `Unsupported feature value type "${entry.value_type}".`);
    } else if (valueType && entry.value_type !== valueType) {
      addProblem(id, `Expected value type "${valueType}", but target catalog has "${entry.value_type}".`);
    }
    if (type) {
      const supported = entry.operations?.[type];
      if (!Array.isArray(supported) || (operator !== undefined && !supported.includes(operator))) {
        addProblem(id, `Operator "${operator}" is not supported for ${type} on this feature.`);
      }
    }
    return entry;
  }

  function checkPredicate(pred) {
    if (!record(pred)) return;
    const expectedType = source(pred.value) ? "source" : finite(pred.value) ? "number" : undefined;
    const entry = featureEntry(catalog, pred.feature_id);
    const opType = (entry?.value_type ?? expectedType) === "source" ? "source" : "scalar";
    checkFeature(pred.feature_id, { type: opType, operator: pred.operator, valueType: expectedType });
  }

  for (const anchor of spec.span?.anchors ?? []) {
    checkPredicate(anchor?.predicate);
  }

  for (const attr of spec.attributes ?? []) {
    const sourceOrder = isSourceOrderAttribute(attr);
    if (attr?.feature_id === "source" && !sourceOrder) {
      checkFeature("source", { forAttribute: true, sourceOrder: false });
      addProblem("source", "Source can only rank as whole-window turn-taking order.");
      continue;
    }
    const entry = checkFeature(attr?.feature_id, {
      forAttribute: true,
      sourceOrder,
      valueType: sourceOrder ? "source" : undefined,
    });
    if (record(attr?.scope) && owns(attr.scope, "source")) {
      checkFeature("source", { type: "source", operator: "=", valueType: "source" });
    }
    if (sourceOrder) continue;
    const expected = attr?.expected;
    if (record(expected) && owns(expected, "trend")) {
      checkFeature(attr.feature_id, {
        type: "trend",
        operator: expected.trend === "increasing" ? ">" : "<",
        valueType: "number",
      });
    } else if (record(expected) && owns(expected, "operator")) {
      const expectedType = source(expected.value) ? "source" : finite(expected.value) ? "number" : undefined;
      const opType = (entry?.value_type ?? expectedType) === "source" ? "source" : "scalar";
      checkFeature(attr.feature_id, { type: opType, operator: expected.operator, valueType: expectedType });
    } else if (record(expected) && owns(expected, "value")) {
      const expectedType = source(expected.value) ? "source" : finite(expected.value) ? "number" : undefined;
      if (expectedType) checkFeature(attr.feature_id, { valueType: expectedType });
    }
  }

  for (const constraint of spec.constraints ?? []) {
    const { type, feature_id: id, left, operator, right } = constraint ?? {};
    const expectedType = type === "source" ? "source" : type === "count" ? undefined : "number";
    const entry = checkFeature(id, { type, operator, valueType: expectedType });
    if (type === "pairwise" && record(right) && owns(right, "feature_id")) {
      const rhs = checkFeature(right.feature_id, { type, operator, valueType: "number" });
      if (entry && rhs && entry.id !== rhs.id && (!text(entry.unit) || entry.unit !== rhs.unit)) {
        addProblem(rhs.id, `Unit "${rhs.unit ?? ""}" does not match "${entry.id}" unit "${entry.unit ?? ""}".`);
      }
    } else if (type === "ratio" && record(left?.denominator) && owns(left.denominator, "feature_id")) {
      const rhs = checkFeature(left.denominator.feature_id, { type, operator, valueType: "number" });
      if (entry && rhs && entry.id !== rhs.id && (!text(entry.unit) || entry.unit !== rhs.unit)) {
        addProblem(rhs.id, `Unit "${rhs.unit ?? ""}" does not match "${entry.id}" unit "${entry.unit ?? ""}".`);
      }
    } else if (type === "trend" && record(left) && owns(left, "source")) {
      checkFeature("source", { type: "source", operator: "=", valueType: "source" });
    } else if (type === "count" && record(left?.predicate)) {
      if (left.predicate.feature_id !== id) {
        addProblem(left.predicate.feature_id ?? id, "Count predicate feature must match constraint feature.");
      }
      checkPredicate(left.predicate);
    } else if (type === "aggregate") {
      if (record(left) && owns(left, "source")) {
        checkFeature("source", { type: "source", operator: "=", valueType: "source" });
      }
      if (record(right) && owns(right, "aggregate")) {
        if (owns(right, "source")) checkFeature("source", { type: "source", operator: "=", valueType: "source" });
        if (owns(right, "feature_id")) {
          const rhs = checkFeature(right.feature_id, { type, operator, valueType: "number" });
          if (entry && rhs && entry.id !== rhs.id && (!text(entry.unit) || entry.unit !== rhs.unit)) {
            addProblem(rhs.id, `Unit "${rhs.unit ?? ""}" does not match "${entry.id}" unit "${entry.unit ?? ""}".`);
          }
        }
      }
    } else if (type === "session-position" && !axes.includes(id)) {
      addProblem(id, "Session-position requires time or progress.");
    }
  }

  return { ok: problems.length === 0, problems };
}

