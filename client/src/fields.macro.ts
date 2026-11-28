// Build-time macro: replaces `@hatch/space-sdk/fields`.
// Imported in `App.tsx` with `{ type: "macro" }`, so Bun executes this
// function while bundling and inlines its (JSON-plain) result — the
// server action code itself never ships in the client bundle.
//
// It reads the same Zod request schemas the server enforces and derives
// the per-field input attributes (name, required, minLength/maxLength,
// min/max, step, type) — so a form can never disagree with what its
// action accepts. The describe logic is a port of the SDK's
// `describeRequest` for the same zod version.

import { Actions } from "../../server/src/actions";

/** Attributes to spread onto the `<input>` that feeds one request field. */
export type FieldProps = {
  name: string;
  required?: boolean;
  minLength?: number;
  maxLength?: number;
  min?: number;
  max?: number;
  step?: number | "any";
  type?: "email" | "url" | "number";
};

type RequestFields<S> = S extends { shape: infer Shape }
  ? { readonly [F in keyof Shape]: RequestFields<Shape[F]> }
  : S extends { element: infer Item }
    ? RequestFields<Item>
    : S extends { unwrap(): infer Inner }
      ? RequestFields<Inner>
      : FieldProps;

/** Input attributes for each action's request fields, keyed by action then field. */
export type ActionFields<A> = {
  readonly [K in keyof A]: A[K] extends { request: infer Req } ? RequestFields<Req> : Record<never, never>;
};

type Described = FieldProps | { [field: string]: Described };

const WRAPPERS = new Set(["optional", "nullable", "default", "prefault", "readonly", "catch"]);
const INTEGER_FORMATS = new Set(["safeint", "int32", "uint32", "int64", "uint64"]);

function tightest(
  pick: (a: number, b: number) => number,
  inclusive: number | undefined,
  exclusive: number | undefined,
  integerStep: number,
): number | undefined {
  const bounds = [inclusive, exclusive === undefined ? undefined : exclusive + integerStep]
    .filter((b): b is number => b !== undefined && Number.isFinite(b) && Math.abs(b) < Number.MAX_SAFE_INTEGER);
  return bounds.length === 0 ? undefined : bounds.reduce(pick);
}

function scalar(node: any, name: string, optional: boolean): FieldProps {
  const props: FieldProps = { name };
  const bag = node._zod.bag ?? {};
  if (node._zod.def.type === "string") {
    if (bag.minimum !== undefined && bag.minimum > 0) {
      props.minLength = bag.minimum;
      if (!optional) props.required = true;
    }
    if (bag.maximum !== undefined) props.maxLength = bag.maximum;
    if (bag.format === "email" || bag.format === "url") {
      props.type = bag.format;
      if (!optional) props.required = true;
    }
    return props;
  }
  if (node._zod.def.type === "number") {
    const integer = bag.format !== undefined && INTEGER_FORMATS.has(bag.format);
    const step = integer ? 1 : 0;
    props.type = "number";
    props.step = integer ? 1 : "any";
    if (!optional) props.required = true;
    const min = tightest(Math.max, bag.minimum, bag.exclusiveMinimum, step);
    const max = tightest(Math.min, bag.maximum, bag.exclusiveMaximum, -step);
    if (min !== undefined) props.min = min;
    if (max !== undefined) props.max = max;
  }
  return props;
}

function describe(start: any, name: string, active: Set<unknown>, parentOptional = false): Described {
  let node = start;
  let optional = parentOptional;
  while (WRAPPERS.has(node?._zod?.def?.type) && node._zod.def.innerType !== undefined) {
    if (node._zod.def.type !== "readonly" && node._zod.def.type !== "catch") {
      optional = true;
    }
    node = node._zod.def.innerType;
  }
  const def = node?._zod?.def;
  if (!def) return { name };
  if (def.type === "object" && def.shape !== undefined) {
    if (active.has(node)) return {};
    active.add(node);
    const fields: Record<string, Described> = {};
    for (const [field, child] of Object.entries(def.shape)) {
      fields[field] = describe(child, field, active, optional);
    }
    active.delete(node);
    return fields;
  }
  if (def.type === "array" && def.element !== undefined) {
    return describe(def.element, name, active, true);
  }
  return scalar(node, name, optional);
}

/** The fields of a request schema, or `{}` when the request is not an object. */
function describeRequest(schema: unknown): Record<string, Described> {
  const node = schema as any;
  if (node?._zod?.def?.type !== "object") return {};
  return describe(node, "", new Set()) as Record<string, Described>;
}

/**
 * Macro entry point. Called in `App.tsx` as `actionFields<typeof Actions>()`
 * with no arguments: the schemas come from the imported `Actions` value.
 * Returns a plain JSON object, so Bun can inline it into the bundle.
 */
export function actionFields<A>(): ActionFields<A> {
  const out: Record<string, unknown> = {};
  for (const [name, def] of Object.entries(Actions as Record<string, { request: unknown }>)) {
    out[name] = describeRequest(def.request);
  }
  return out as unknown as ActionFields<A>;
}
