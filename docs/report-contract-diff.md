# Review public report contract changes

Run `bun scripts/diff-reports.ts pinned.json candidate.json` with two trusted, local
OpenAPI 3 JSON exports of the public v1 Reports API. Keep the approved export
pinned for the review. The Realtime test fixture pins a subset of an approved v1
export with SHA-256
`a87502df68a9aa021d04c9a22c1cd44e7f163837125d5ff0d690f22eefeb2e1d`.

The JSON array lists GET changes under `/v1/reports/`. Review new routes,
effective security, optional and required query inputs and removed fields in
the JSON 200 response. An optional query addition is a compatibility candidate.
Check its meaning and authorization before exposing it. The script registers
nothing and never contacts a server.

Use public exports only. Writes and operations marked `x-internal` or
`x-private` are excluded. The comparison follows local parameter, response
and schema references. It does not validate all OpenAPI semantics, compare
response value types or distinguish alternatives within a union. An empty diff
does not prove compatibility.
