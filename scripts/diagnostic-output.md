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
Use a conservative whole-call default of at most 8192 serialized UTF-8 bytes,
including every emitted block. Choose a smaller budget that fits remaining
conversation context; a transport-safe aggregate can still exceed that context.
Apply the same byte-preflighted semantic projection to repository text and API
data. Narrow selectors and split larger diagnostics into independent source
records or semantic sections before emission; retain raw originals privately.
This diagnostic default does not limit source access or requested artifact delivery.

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

## Connector Results

Decode stored tool-output strings privately before applying diagnostic budgets.
A JSON-encoded output is still a raw envelope until parsed. Choose one equivalent
structured or rendered payload, exclude recursive tool-output fields, and emit
only explicitly selected semantic scalars once under the whole-call budget.
Passing a raw-wrapper byte limit does not make the wrapper a semantic projection.
Do not emit both `content` and `structuredContent`, or copy nested result/history
fields through a selected parent record.

After inspecting the actual schema, decode one representation once and supply an
explicit semantic scalar projection for each selected record, including a single
record. Selecting a whole record can retain nested source content even when it
passes size limits; choose each needed field rather than returning the record.
Combine every intended diagnostic value into one projection and call `text()`
only after `projectDiagnostic` returns. The
function checks nested array/map cardinality and the complete serialized UTF-8
size before returning any output. Keep recursive tool content and binary payloads
out of the selection. Preserve requested artifact delivery separately.

For an inspected stored JSON result with an equivalent structured payload, select
that payload and leave the other representation private. This example projects
conversation metadata only; it deliberately excludes each entry's raw output.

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
payload assignment; do not emit both. If the question concerns an executed
operation, inspect its owning output separately and select the actual operation,
subject and result from its declared schema. Keep unresolved envelopes private
and emit shape/count metadata until their boundaries are established. Apply one
aggregate projection to all intended outputs before the first emission.

For rendered multi-message results, parse the response privately into individual
messages before selecting diagnostic content. Select only needed metadata,
provenance and individually chosen non-secret semantics; never emit whole
rendered history or preview fields, even when byte and cardinality checks pass.
Access and login context requires the same semantic selection before transfer
or emission. Field names, short prefixes and passing size limits do not establish
safety. If message boundaries are unresolved, keep the raw field private and
emit only bounded shape or count metadata until the structure is understood.
Preserve authorized private credential use, source reads and original raw
history. Do not add keyword classifiers or global source restrictions.

For rich content, inspect the declared format before selecting text. A bounded
prefix of a raw rich body can still contain embedded media bytes. Prefer
source-native plain text or format-aware parsed text nodes; do not strip
angle-bracket patterns from ordinary prose or formatted values.

For declared HTML, prepare a private JSON record with explicit format/content
and optional source metadata, then reuse the structural projection:

```json
{"format":"html","content":"<p>Visible text</p>","source":{"id":"source-reference"}}
```

```sh
uv run --no-project python -m ast scripts/project-rich-content.py > PRIVATE_SYNTAX_CHECK
uv run --no-project python scripts/project-rich-content.py PRIVATE_INPUT_JSON NEW_PRIVATE_JSON
node scripts/project-diagnostic.mjs NEW_PRIVATE_JSON '{text,source,links,media}' 4000 20
```

The helper parses HTML without rendering or fetching anything, keeps text and
ordinary link references, and replaces data-URL media/link targets with embedded
media metadata. It omits comments, script/style bodies and inline SVG content.
Explicit format "text" preserves ordinary text verbatim, including literal
angles and encoded-looking values; it must not be used to relabel a rich body.
Other formats require their native structural representation. Source metadata
must itself be a selected provenance record, never a copied raw provider body.
The new output stays private until the existing whole-call projection guard
passes; raw input and separately requested media delivery remain untouched.

For semantic JSON readback, reuse the internal comparator instead of generating
comparison expressions. Save expected data, actual data and a selection file
privately. Each side declares JSON paths for its record collection, identity and
complete comparison value. An empty path selects the root; path segments are
literal object keys or array indexes.

```json
{
  "expected": {"records": [], "identity": ["id"], "value": ["payload"]},
  "actual": {"records": ["rows"], "identity": ["key"], "value": ["payload"]}
}
```

Validate the checked-in program separately, then compare the files:

```sh
node --check scripts/compare-diagnostic.mjs
node scripts/compare-diagnostic.mjs EXPECTED_JSON ACTUAL_JSON SELECTION_JSON 4000 20
```

The selected collection is joined by unique identity. All selected payload
fields are compared, ignoring object-key insertion order while preserving every
payload array's order. Missing paths, duplicate identities and invalid shapes
withhold comparison. Output contains counts and bounded difference identities,
never payload bodies; byte/cardinality preflight precedes emission. Exit status
is 0 for equality, 1 for differences and 2 for invalid or withheld diagnostics.
This file-based helper is outside the product CLI and performs no mutations.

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

Before scoped repository reads, verify the root from workspace metadata and
nested paths from bounded directory/file listings. Derive paths from that
inventory rather than conventional directory guesses. Verify every selected
search root against the actual source being searched: current working-tree
inventory, including authorized uncommitted and untracked sources, or the
specified revision tree for historical reads. Include every root combined in
one invocation. Capture the search producer's exit status and error
stream separately from downstream filters or pipeline success. Missing roots or
producer failures mean incomplete coverage even when valid roots return matches;
correct the root selection and rerun before assessing absence or completeness.
For every prose or source-file read, capture raw content privately. Discover
section headings and select the current authoritative semantic section before
selecting its content. Keep historical matches and raw search results private;
project selected sections through the same aggregate serialized UTF-8 byte and
collection-cardinality guard before any emission. Fixed line ranges, head/sed
limits, search context windows and transport token caps do not bound serialized
output, since a single line or paragraph can exceed the whole-call budget.

This is a reusable caller preflight, not a global tool-transport interceptor.
Callers must route their complete intended text emission through it.

Before choosing an alternate retrieval path, classify the response by its stated
reason. Explicit policy or source exclusions prohibit alternate retrieval and
use of the excluded material, including previously obtained copies; withdraw
reliance on that evidence without deleting historical records. Transport,
connection or missing-scope failures permit existing authorized fallback only
when the source is not excluded, and grant no new permissions. Respect the
stated exclusion scope and continue independently permitted sources and work.
Ordinary source access and separately requested artifact delivery remain unchanged.
