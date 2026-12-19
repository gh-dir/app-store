# GitHub App Manager

Lets GitHub Actions workflows act as one of your GitHub Apps, without storing an app private key or a personal access token in the repository.

A workflow presents its short-lived GitHub OIDC token. The service verifies it (issuer, audience, and the calling workflow against the app's rules) and issues a GitHub App installation token limited to the permissions and repositories that rule grants.

## Token exchange API

The endpoint follows [RFC 8693 OAuth 2.0 Token Exchange](https://www.rfc-editor.org/rfc/rfc8693).

```
POST https://github-app-manager.vercel.app/api/token
Content-Type: application/x-www-form-urlencoded

grant_type=urn:ietf:params:oauth:grant-type:token-exchange
&subject_token=<GitHub Actions OIDC token>
&subject_token_type=urn:ietf:params:oauth:token-type:id_token
&requested_token_type=urn:ietf:params:oauth:token-type:access_token
&audience=https://github-app-manager.vercel.app
&app_id=<GitHub App ID>
&installation_id=<installation ID>
```

| Parameter | Required | Description |
| --- | --- | --- |
| `grant_type` | yes | `urn:ietf:params:oauth:grant-type:token-exchange` |
| `subject_token` | yes | The workflow's OIDC token. Its `aud` must be `https://github-app-manager.vercel.app`, unless the app has its own audience configured. |
| `subject_token_type` | yes | `urn:ietf:params:oauth:token-type:id_token` (`…:jwt` is also accepted). |
| `requested_token_type` | no | `urn:ietf:params:oauth:token-type:access_token` |
| `audience` | no | This token service (the OIDC token's `aud`). If sent, it must match. |
| `app_id` | yes | The GitHub App ID. |
| `installation_id` | no | Installation to issue the token for. It must match the workflow rule's `installations`: `own` (the default) is the calling repository's account, `*` is every installation of the app, and a list is account-login globs such as `gh-*`. An app pin (`installationId` or `installationOwner`) still narrows that set. Defaults to the pin, else the installation on the calling repository. |

A JSON body with the same fields also works.

Success (`200`):

```json
{
  "access_token": "ghs_…",
  "issued_token_type": "urn:ietf:params:oauth:token-type:access_token",
  "token_type": "Bearer",
  "expires_in": 3599,
  "scope": "contents:read issues:write"
}
```

Errors use the OAuth error format, for example `{"error": "access_denied", "error_description": "No workflow rule matches …"}`. Codes: `unsupported_grant_type`, `invalid_request` (missing or invalid parameter or subject token), `invalid_target` (unknown app, audience mismatch, installation not allowed or app not installed), `access_denied` (`403`, no matching workflow rule).

### List installations

Both endpoints authenticate with the workflow's OIDC token as a Bearer token. The same workflow-rule checks as the token exchange apply, and the rows are the installations a token can be issued for. Each rule's `installations` selects the calling account (`own`, the default), every installation (`*`), or account-login globs. An env-configured `installationId` or `installationOwner` narrows that set further. No app JWT is ever handed out.

#### All apps

```
GET https://github-app-manager.vercel.app/api/installations
Authorization: Bearer <GitHub Actions OIDC token>
```

Returns one flat row per installation, across every app whose workflow rule allows this caller. Apps whose rules don't match are left out, and so are apps with their own audience configured. Each row is `app_id` and `installation_id`:

```json
[
  { "app_id": "123456", "installation_id": 4567, "account": { "login": "acme", "type": "Organization" }, "repository_selection": "all", "permissions": { "contents": "read" } },
  { "app_id": "789012", "installation_id": 8910, "account": { "login": "octo", "type": "User" }, "repository_selection": "selected", "permissions": { "issues": "write" } }
]
```

#### One app

```
GET https://github-app-manager.vercel.app/api/apps/<app_id>/installations
Authorization: Bearer <GitHub Actions OIDC token>
```

Returns that app's installations in the same flat shape. Errors use the same OAuth error format as the token exchange.

```json
[
  { "app_id": "123456", "installation_id": 4567, "account": { "login": "acme", "type": "Organization" }, "repository_selection": "all", "permissions": { "contents": "read" } }
]
```

The `access_token` is a normal installation token, so it works directly against `https://api.github.com`, with `gh`, and with Octokit. The job needs `permissions: id-token: write` to request the OIDC token.

## Actions

This repository provides four actions. All of them request the OIDC token and call the service for you. None of them change `GITHUB_TOKEN` or export environment variables, so the rest of the job keeps the normal workflow token.

| Action | Use it to |
| --- | --- |
| `din-vin/github-token/actions/token@main` | Get the app token as a masked step output. |
| `din-vin/github-token/actions/cli@main` | Run a shell script with `gh` authenticated as the app. |
| `din-vin/github-token/actions/nodejs@main` | Run JavaScript with an Octokit client authenticated as the app. |
| `din-vin/github-token/actions/installations@main` | Output the installations of every app the workflow may use (or one app), ready for a job matrix. |

Each action runs the exchange inline in its own `action.yml`, with no shared scripts.

Common inputs:

| Input | Required | Default | Description |
| --- | --- | --- | --- |
| `app-id` | yes (optional for `installations`) | | The GitHub App ID. |
| `installation-id` | no | configured / calling repo | Installation to issue the token for. Not used by `installations`. |
| `token-endpoint` | no | `https://github-app-manager.vercel.app/api/token` | Token exchange endpoint. |
| `audience` | no | endpoint origin | `aud` for the OIDC token. Only set this if the app has its own audience configured. |

### Exchange: `din-vin/github-token/actions/token`

Outputs the token, masked in logs. It's only available where you reference it, so pass it to the steps that need it.

| Output | Description |
| --- | --- |
| `access-token` | GitHub App installation token. |
| `expires-in` | Seconds until it expires. |
| `scope` | Granted permissions, as `name:level` separated by spaces. |

```yaml
- name: Get app token
  id: app
  uses: din-vin/github-token/actions/token@main
  with:
    app-id: "123456"

- name: Use it in one step
  run: gh issue list
  env:
    GH_TOKEN: ${{ steps.app.outputs.access-token }}
```

To give every later step the app token, set it at the job level yourself, for example `echo "GH_TOKEN=${{ steps.app.outputs.access-token }}" >> "$GITHUB_ENV"`.

### gh CLI: `din-vin/github-token/actions/cli`

Runs `run` with `GH_TOKEN` set to the app token, for that step only.

```yaml
- uses: din-vin/github-token/actions/cli@main
  with:
    app-id: "123456"
    run: |
      gh repo list ${{ github.repository_owner }} --limit 20
      gh issue create --title "Opened by the app" --body "Hello"
```

### Octokit: `din-vin/github-token/actions/nodejs`

Runs `run` through `actions/github-script` with an Octokit client authenticated as the app. `octokit` (also `github`), `context`, `core`, `exec`, `glob`, `io` and `require` are available. The returned value becomes the `result` output.

```yaml
- id: repos
  uses: din-vin/github-token/actions/nodejs@main
  with:
    app-id: "123456"
    run: |
      const { data } = await octokit.rest.apps.listReposAccessibleToInstallation()
      return data.repositories.map((r) => r.full_name)

- run: echo '${{ steps.repos.outputs.result }}'
```

### Installations: `din-vin/github-token/actions/installations`

Outputs the installations the workflow may get tokens for. Leave out `app-id` to list them across every app, or set it to list one app's. Every entry has the same shape, so it plugs straight into `matrix.include` and runs one job per installation:

```yaml
jobs:
  installations:
    runs-on: ubuntu-latest
    permissions:
      id-token: write
    outputs:
      installations: ${{ steps.list.outputs.installations }}
      count: ${{ steps.list.outputs.count }}
    steps:
      - id: list
        uses: din-vin/github-token/actions/installations@main

  per-installation:
    needs: installations
    if: needs.installations.outputs.count != '0'
    runs-on: ubuntu-latest
    permissions:
      id-token: write
    strategy:
      fail-fast: false
      matrix:
        include: ${{ fromJSON(needs.installations.outputs.installations) }}
    name: ${{ matrix.account.login }} (app ${{ matrix.app_id }})
    steps:
      - uses: din-vin/github-token/actions/cli@main
        with:
          app-id: ${{ matrix.app_id }}
          installation-id: ${{ matrix.installation_id }}
          run: gh api /installation/repositories --jq '.repositories[].full_name'
```

| Output | Description |
| --- | --- |
| `installations` | JSON array of `{ app_id, installation_id, account: { login, type }, repository_selection, permissions }`. |
| `count` | Number of installations. |

## Without the actions: inline exchange step

Call the endpoint from a plain `run` step and output the token. Then set it in `env` of only the step that uses Octokit, under a name other than `GITHUB_TOKEN` (here `APP_TOKEN`), so other steps keep the normal workflow token.

```yaml
permissions:
  id-token: write
  contents: read

env:
  TOKEN_ENDPOINT: https://github-app-manager.vercel.app/api/token
  APP_ID: "123456"

jobs:
  sync:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - run: npm install @octokit/rest

      - name: Exchange OIDC token for app token
        id: app
        run: |
          subject_token=$(curl -fsS -G "$ACTIONS_ID_TOKEN_REQUEST_URL" \
            --data-urlencode "audience=${TOKEN_ENDPOINT%/api/token}" \
            -H "Authorization: bearer $ACTIONS_ID_TOKEN_REQUEST_TOKEN" | jq -r '.value')
          echo "::add-mask::$subject_token"

          access_token=$(curl -fsS -X POST "$TOKEN_ENDPOINT" \
            --data-urlencode 'grant_type=urn:ietf:params:oauth:grant-type:token-exchange' \
            --data-urlencode "subject_token=$subject_token" \
            --data-urlencode 'subject_token_type=urn:ietf:params:oauth:token-type:id_token' \
            --data-urlencode "audience=${TOKEN_ENDPOINT%/api/token}" \
            --data-urlencode "app_id=$APP_ID" | jq -r '.access_token')
          echo "::add-mask::$access_token"
          echo "access-token=$access_token" >> "$GITHUB_OUTPUT"

      - name: Call GitHub as the app
        run: node scripts/as-app.mjs
        env:
          APP_TOKEN: ${{ steps.app.outputs.access-token }}
```

```js
// scripts/as-app.mjs
import { Octokit } from '@octokit/rest'

const { APP_TOKEN, GITHUB_REPOSITORY } = process.env
const [owner, repo] = GITHUB_REPOSITORY.split('/')

const octokit = new Octokit({ auth: APP_TOKEN })

const { data: issue } = await octokit.rest.issues.create({
  owner,
  repo,
  title: 'Created by the GitHub App via OIDC',
})
console.log(`Created ${issue.html_url}`)
```

## Notes

- **Token lifetime:** installation tokens last up to one hour (see `expires-in`). Exchange a new one in each job rather than sharing one across a workflow.
- **Permissions:** the token only has the permissions configured on the matching workflow rule. A call that needs more fails with GitHub's usual `403`/`404`.
- **Repositories:** the token can only reach the repositories listed on the matching workflow rule (`["*"]` means every repository in the installation).
- **Callers:** a workflow rule matches the `job_workflow_ref` claim, which names the workflow file. A reusable workflow has the same `job_workflow_ref` in every repository that calls it, so each rule also limits which repositories may run it through `callers`. The default, `owner`, accepts only repositories of the account that owns the workflow file. Use a list of `owner/repo` globs (for example `["acme/*", "partner/deploy"]`) to allow other accounts, or `"*"` for any repository.
- **Repository IDs:** each rule also requires the numeric GitHub `repository_id` values allowed to run it. Obtain them with `gh api repos/OWNER/REPO --jq .id` and configure them alongside the caller name filter. The service checks this signed OIDC claim as well as repository names, so deleting and recreating a repository with the same name does not preserve access. Existing rules without IDs deny requests until updated.
- **Using the actions from other repositories:** `uses: din-vin/github-token/actions/…@main` works from any repository only if this repository is public. If it's private, allow access under **Settings → Actions → General → Access**, or copy the inline step instead. Pin to a tag or commit SHA rather than `@main` for stable workflows.
- **Calling GitHub:** the service only issues tokens. Requests go straight from the workflow to `https://api.github.com` with the issued token; nothing is forwarded through this service.
- **Debugging:** every token endpoint response includes an `x-trace-id` header. Include it when reporting a failed exchange.


## CI smoke URLs

OIDC **scenarios run in this repo** (`Sanity` / `sanity-tests` + `scenario-*`). `gh-app-tests` only provides fixture repos:

| Fixture | Role |
| --- | --- |
| `gh-app-tests/private-repo` | private contents / issues allow |
| `gh-app-tests/restricted-repo` | cross-repo deny / allow |
| `gh-app-tests/public-repo` | public contrast |

`Sanity` (`sanity-tests.yml`) is a **Vercel Deployment Check** (GitHub status context `Sanity` on the app-store project). It does **not** run on fork PRs. On same-repo PRs it uses `pull_request` and waits for the Preview deployment URL. After this workflow is on `main`, Vercel also triggers it via `repository_dispatch` (`vercel.deployment.ready` / `success`). Only a trusted run whose summary succeeded may write the `Sanity` commit status. Vercel fork protection should keep fork PRs from deploying. Scenario jobs publish `report.json` / JUnit; actions scenarios exercise `./actions/token` + `./actions/cli`.

## Release


GitHub Actions → **release** (workflow dispatch) on `main`:

1. **preview Sanity** — runs in-repo `sanity-tests` against `github-app-store-preview.vercel.app`
2. **tag + GitHub Release** — creates `vX.Y.Z` and moving major tag (`v1`, …) for pinning `uses: din-vin/github-token/actions/…@vX.Y.Z`
3. **post-prod oidc smoke** — exchanges against production `https://github-app-manager.vercel.app` (app `6220512`, `metadata:read`) and asserts allow/deny

Preview deploys need `VERCEL_AUTOMATION_BYPASS_SECRET` for protected Preview URLs.

## Development

```bash
pnpm install
pnpm dev
```
