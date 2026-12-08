# Diagnostic Output

Capture structured API, native and CLI JSON responses privately before any tool
stdout, including filtered reads and shell wrappers. Request filters do not bound
response size or remove sibling collections. Inspect the exact nested schema and
collection counts first, then select needed rows and scalar fields from one
decoded representation.
Before traversing any value, positively check `typeof` and `Array.isArray`.
A string shape reports only its type and length; never enumerate its character
indices as object keys. An object map reports its count and only relevant,
bounded keys when those keys are needed. After any type or shape failure,
re-inspect all affected nested types before selecting fields or resuming traversal.
Route shape, error and source projections through `projectDiagnostic` together
under one aggregate byte/cardinality budget before the first emission.

The same checks apply to provider responses and persisted baseline or snapshot
envelopes. Inspect both comparison inputs independently and positively validate
the selected record collections before comparing them. Preserve the original
capture and last good baseline on a shape failure; emit the bounded recovery
probe before correcting selectors rather than treating an envelope as an array.

Shape probes obey the same budgets. Dynamic object keys are record data rather
than fixed schema fields: use map counts and select only relevant bounded keys
when needed, checking cardinality and total serialized bytes before emission.
Selecting a parent map also selects all its descendants. A short sibling text
block does not bound a structured object. Apply explicit collection and complete
serialized-byte budgets before emitting the selected output. Bound each selected
record's text as well, including task notes, then check the aggregate across all
records and output blocks; selecting fields alone does not bound their values.
Terminal output caps and presentation truncation operate too late to provide
this preflight.

Before preparing a private input replacement, inspect destination existence and
current contents. Represent an existing-path replacement as one update; never
submit contradictory or duplicate operations for the same path, such as deleting
and adding it in one patch. For recurring structured observations, reuse a
validated private writer that serializes the complete value once with
`JSON.stringify` and writes it in one operation after that inspection, instead of
assembling patches or interpolating payloads into shell code. Preserve unrelated
fields and permissions, and read back the intended value after writing.

Treat filesystem inventories as structured diagnostics: select relevant entries,
report counts and bound names before emission instead of dumping a directory.
When generating source, preserve literal replacement data using the language's
literal-safe operation; replacement templates can reinterpret payload characters.
Read back and syntax-check the complete generated source before execution.
For behavioral comparisons, exercise the same inputs on each actual baseline
before attributing a regression; separate existing limitations from new changes.

Before executing generated orchestration, save the complete program privately and
syntax-check it without executing reads, projections or emissions. Use the
intended runtime and module mode, including for native orchestration snippets;
for V8 JavaScript modules, `node --check --input-type=module < PRIVATE_JS` checks
syntax without running the program. Separately verify host API availability.
Check the complete assembled program again after edits, rather than only its
fragments. Prefer straightforward statements and reuse validated scaffolding.

Before using any recipe, verify its root, referenced resources and their
dependencies against the actual maintained checkout and revision. Check the
tracked tree, sparse-checkout selection and the owning revision's documented
preparation workflow as well as filesystem existence. An omitted tracked file
or a declared generated/installed prerequisite is a preparation gap. A required
resource absent from both the revision and its declared preparation is a source
or packaging gap. Complete the same-revision workflow in an owned checkout
before validation; do not substitute an unverified helper from another checkout
or branch.

For generated Node programs and Bash wrappers, use the internal checked-file
runner instead of separate ad hoc check/execute commands:

```sh
node scripts/run-diagnostic.mjs PRIVATE_PROGRAM.mjs PRIVATE_DIRECTORY 65536 262144
```

The final arguments explicitly bound program bytes and captured bytes per phase.
Use `.mjs` or `.cjs` for Node module mode, or `.sh` for Bash (`bash -n`). The
runner creates an owner-only private snapshot, checks it with its selected
runtime, verifies its bytes are unchanged, and executes that same file once only
if the check succeeds.
The current working directory and environment are inherited. Resolve imports and
input files from verified absolute paths: the snapshot lives in its own directory.
This runner executes Node or Bash programs; native host operations still run in
their original host after their separate parse-only check.

The bounded receipt names a subdirectory under `PRIVATE_DIRECTORY` containing the
complete program, detailed receipt and private stdout/stderr logs. Raw logs never
reach tool output. HTTP wrappers should capture bodies with `curl -o` into
execution-owned private files, verify transport/HTTP status and expected content
before parsing, then use the existing projection helper; apply the same private
capture to error bodies. Use a fresh private capture directory per execution on
storage with verified free capacity, rather than shared temporary filenames.
On a failed write, preserve the original filesystem error and stop dependent
parsing or persistence claims. Inspect the destination mount's free space and
inodes; an empty or partial file after `ENOSPC` does not establish malformed data
or denied access. Use available authorized storage and verify complete writes by
readback. Clean up only verified obsolete scratch owned by the current workflow;
preserve unrelated artifacts and history, and verify capacity before reporting
space restored.
Excess log bytes are discarded and `outputComplete` becomes false; the process
continues so output limits cannot interrupt an in-flight mutation. Its exit status is retained separately from capture completeness.
Inspect/project private logs with the existing helper before emission. Incomplete
capture is not a reason to replay an already executed mutation. The runner is an
opt-in internal workflow, not a product command or a global execution interceptor.

Import `projectDiagnostic` from `scripts/project-diagnostic.mjs` in Node. In a
restricted orchestration runtime, load its self-contained function body from that
maintained source into the caller; it requires no Node or browser globals.
Initialize it from that source for each execution lifecycle, or positively verify
a cached callable before reuse. A transient tool store is not durable
initialization: a missing or non-callable cached value requires loading the same
maintained function before source reads or emission. Retain raw native results
privately for later shape-informed selection. Turn-local tool stores are
disposable caches, never cross-turn prerequisites. Before dereferencing any
cached value, verify both its existence and expected shape. Recover required
state from inspected durable source or a bounded private file when a cache is
absent or incompatible; do not depend on a previous turn having initialized it.

```js
const describe = (value, relevantKeys = []) => {
  if (!Array.isArray(relevantKeys)) throw new Error("Shape keys require an array");
  if (value === null) return {type: "null"};
  if (Array.isArray(value)) return {type: "array", count: value.length};
  if (typeof value === "string") return {type: "string", length: value.length};
  if (typeof value === "object") {
    const keys = Object.keys(value);
    const selected = relevantKeys.filter(key => Object.hasOwn(value, key)).slice(0, 5);
    return {type: "object", count: keys.length, ...(selected.length ? {keys: selected} : {})};
  }
  return {type: typeof value};
};
const shape = projectDiagnostic(raw, value => {
  const envelope = describe(value);
  if (envelope.type !== "object") return {envelope};
  return {
    structured: describe(value.structuredContent),
    content: describe(value.content),
  };
}, {bytes: 1000, items: 10});
text(shape);
```

After inspecting the actual schema, decode one representation once and supply an
explicit selector for that schema. Combine every intended diagnostic value into
one projection and call `text()` only after `projectDiagnostic` returns. The
function checks nested array/map cardinality and the complete serialized UTF-8
size before returning any output. Keep recursive tool content and binary payloads
out of the selection. Preserve requested artifact delivery separately.

## Shape Recovery

After decoding one inspected stored JSON representation, reuse the shape helper
and emit either selected metadata or its bounded recovery record.

<!-- connector-projection-example -->
```js
const decoded = JSON.parse(savedEntry.output);
const object = decoded !== null && typeof decoded === "object" && !Array.isArray(decoded);
const payload = object ? decoded.structuredContent : undefined;
const diagnostic = projectDiagnostic(payload, value => {
  const records = value && typeof value === "object" && !Array.isArray(value)
    ? value.entries : undefined;
  const invalid = Array.isArray(records)
    ? records.findIndex(record => !record || typeof record !== "object" || Array.isArray(record)) : -1;
  if (!Array.isArray(records) || invalid !== -1) {
    return {error: "Inspect result types", shape: {
      envelope: describe(decoded), payload: describe(value), entries: describe(records),
      content: describe(object ? decoded.content : undefined),
      message: describe(object && Array.isArray(decoded.content) ? decoded.content[0] : undefined),
      invalidRecord: invalid === -1 ? undefined : {index: invalid, shape: describe(records[invalid])},
    }};
  }
  return {status: value.status, entries: records.map(entry => ({id: entry.id, kind: entry.kind}))};
}, {bytes: 1500, items: 10});
text(diagnostic);
```

The connector example reuses `describe` from the shape probe above. Request
map keys explicitly, for example `describe(map, ["entries"])`, only when the
selected question requires those keys; count-only probes remain count-only.
A shape error emits one budgeted recovery record covering the envelope, payload,
collection and selected nested record types. Inspect that probe before correcting
the read or selector; never resume the failed traversal from an assumed shape.

For a rendered-only JSON shape, use
`const payload = object && Array.isArray(decoded.content) && decoded.content[0] && typeof decoded.content[0] === "object" && typeof decoded.content[0].text === "string" ? JSON.parse(decoded.content[0].text) : undefined;` instead of the structured
payload assignment; do not emit both.

## Discovery and Schemas

Discovery and schema introspection use the same type-first selector and whole-call
budgets as source data. Search authorized metadata privately; first emit only a
bounded set of tool names and its count. After choosing an exact operation, read
only that operation's needed contract under a fresh aggregate byte/cardinality
preflight. Keep complete catalogs and unselected descriptions private. An exact
contract that exceeds the budget requires a narrower semantic read, not truncation.
This changes diagnostic output only, without restricting discovery or tool access.

Before source inspection, establish the input kind from its authoritative contract or a bounded type probe; do not read executable or unknown binary content as prose. Select exact verified nonsecret environment fields rather than dumping a namespace. Check runtime path constraints and actual temporary/output filesystems before invocation, and match validation inputs to their authoritative API object or collection contracts. Line counts do not bound byte volume: select relevant semantic source spans under the same aggregate budget before emission. Bound diagnostic comparison and recovery traversals by validated input lengths, including empty and equal inputs.

These examples reuse `describe` above. `matches` is the current question's selector,
and `selectedName` is an exact name chosen from the bounded discovery result.

<!-- discovery-names-example -->
```js
const discovery = projectDiagnostic(catalog, value => {
  if (!Array.isArray(value)) return {catalog: describe(value)};
  const invalid = value.findIndex(tool => !tool || typeof tool !== "object" || Array.isArray(tool) || typeof tool.name !== "string");
  if (invalid !== -1) return {invalid, tool: describe(value[invalid])};
  const selected = value.filter(matches);
  return {count: selected.length, names: selected.slice(0, 8).map(tool => tool.name)};
}, {bytes: 1500, items: 10});
text(discovery);
```

<!-- discovery-contract-example -->
```js
const contract = projectDiagnostic(catalog, value => {
  if (!Array.isArray(value)) return {catalog: describe(value)};
  const selected = value.find(tool => tool && typeof tool === "object" && !Array.isArray(tool) && tool.name === selectedName);
  return selected ? {name: selected.name, contract: typeof selected.description === "string" ? selected.description : describe(selected.description)} : {found: false};
}, {bytes: 4000, items: 10});
text(contract);
```

For schema probes, use only fixed relevant field names from the inspected schema.
Positively check `typeof` and `Array.isArray` before object/collection traversal;
never emit scalar character indices or enumerate dynamic record-key inventories.
Record maps stay count-only. Fixed-field probes report each selected value's shape
before deeper selection, including malformed and scalar schema values.

<!-- schema-shape-example -->
```js
const schemaShape = projectDiagnostic(schema, value => {
  const root = describe(value);
  if (!value || typeof value !== "object" || Array.isArray(value)) return {schema: root};
  return {schema: root, type: describe(value.type), properties: describe(value.properties), required: describe(value.required), items: describe(value.items)};
}, {bytes: 1500, items: 10});
text(schemaShape);
```

Combine every intended names, contract, shape or error block into one selected
value before emission if more than one is returned in the same call. The example
budgets are alternatives per stage, not additive permissions for one call.

For shell searches, capture `rg --json` to a private file before printing anything.
Convert its JSON lines privately to a JSON array, inspect bounded field metadata,
then run the same file selector helper with explicit byte/cardinality budgets:

```sh
node scripts/project-diagnostic.mjs PRIVATE_JSON 'EXPLICIT_JQ_SELECTOR' 4000 20
```

Select filenames and line numbers before reading matching content. A match count
or short neighboring line does not bound a long matching line. If a selected
whole line exceeds the budget, select a smaller relevant field or use a separate
bounded source read. Rejected emissions produce no partial source output.

This is a reusable caller preflight, not a global tool-transport interceptor.
Callers must route their complete intended text emission through it. Provider
access, source exclusions and ordinary artifact delivery remain unchanged.
