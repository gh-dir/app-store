#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'

const dir = process.argv[2] || 'test-results/scenarios'
const outDir = process.argv[3] || 'test-results'
fs.mkdirSync(outDir, { recursive: true })
const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.json')) : []
const scenarios = files.map((f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')))
scenarios.sort((a, b) => a.id.localeCompare(b.id))

const passed = scenarios.filter((s) => s.status === 'passed').length
const failed = scenarios.filter((s) => s.status === 'failed').length
const skipped = scenarios.filter((s) => s.status === 'skipped').length
const report = {
  schema_version: 1,
  suite: 'oidc-exchange',
  suite_id: 'oidc-exchange',
  name: 'OIDC token exchange scenarios',
  status: failed ? 'failed' : scenarios.length === 0 ? 'failed' : 'passed',
  counts: { total: scenarios.length, passed, failed, skipped },
  scenarios,
  labels: {
    feature: 'oidc-token-exchange',
    layer: 'e2e',
    framework: 'github-actions',
  },
  artifacts: {
    junit: 'junit.xml',
    report: 'report.json',
  },
  generated_at: new Date().toISOString(),
  source: {
    repository: process.env.GITHUB_REPOSITORY || null,
    sha: process.env.GITHUB_SHA || null,
    run_id: process.env.GITHUB_RUN_ID || null,
    run_url: process.env.GITHUB_SERVER_URL && process.env.GITHUB_REPOSITORY && process.env.GITHUB_RUN_ID
      ? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`
      : null,
    workflow: process.env.GITHUB_WORKFLOW || null,
  },
}
fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify(report, null, 2))

const esc = (s) =>
  String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')

const cases = scenarios
  .map((s) => {
    const asserts = (s.assertions || [])
      .map((a) => {
        if (a.status === 'failed') {
          return `<testcase classname="${esc(s.id)}" name="${esc(a.id)}" time="0"><failure message="${esc(a.message)}"/></testcase>`
        }
        if (a.status === 'skipped') {
          return `<testcase classname="${esc(s.id)}" name="${esc(a.id)}" time="0"><skipped/></testcase>`
        }
        return `<testcase classname="${esc(s.id)}" name="${esc(a.id)}" time="0"/>`
      })
      .join('\n')
    return asserts || `<testcase classname="${esc(s.id)}" name="${esc(s.id)}" time="${(s.duration_ms || 0) / 1000}"${s.status === 'failed' ? `><failure message="${esc(s.name)}"/></testcase>` : '/>'}`
  })
  .join('\n')

const junit = `<?xml version="1.0" encoding="UTF-8"?>
<testsuite name="oidc-exchange" tests="${report.counts.total}" failures="${report.counts.failed}" skipped="${report.counts.skipped}" time="0" timestamp="${report.generated_at}">
${cases}
</testsuite>
`
fs.writeFileSync(path.join(outDir, 'junit.xml'), junit)

const lines = [
  `### OIDC exchange suite: **${report.status}**`,
  '',
  `| Scenario | Status | Duration |`,
  `| --- | --- | --- |`,
  ...scenarios.map((s) => `| \`${s.id}\` | ${s.status} | ${s.duration_ms ?? 0}ms |`),
  '',
  `Totals: ${passed} passed, ${failed} failed, ${skipped} skipped, ${report.counts.total} total.`,
  '',
  `Artifacts: \`report.json\` (schema_version=1), \`junit.xml\`.`,
]
const summary = process.env.GITHUB_STEP_SUMMARY
if (summary) fs.appendFileSync(summary, lines.join('\n') + '\n')
console.log(JSON.stringify({ status: report.status, counts: report.counts, source: report.source }, null, 2))
if (failed || scenarios.length === 0) process.exit(1)
