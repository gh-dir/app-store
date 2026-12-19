#!/usr/bin/env bash
# Dispatch (optional) and wait on a remote Actions run, mirroring each remote job
# as a Check Run on this repo's HEAD_SHA — named like oidc-tests (scenario-*).
#
# Tokens:
#   REMOTE_GH_TOKEN  — workflow:write + actions:read on --repo (falls back to GH_TOKEN)
#   GH_TOKEN / GITHUB_TOKEN — checks:write on $GITHUB_REPOSITORY
set -euo pipefail

REMOTE_REPO=""
WORKFLOW=""
RUN_ID=""
REF="main"
HEAD_SHA="${GITHUB_SHA:-}"
NAME_PREFIX="" # empty → use oidc-tests-style names only
POLL_SECONDS=5
INPUTS=()
SKIP_JOBS_REGEX='^(resolve|summary)$'

usage() {
  cat <<'EOF'
Usage:
  mirror-remote-run.sh --repo OWNER/REPO --workflow file.yml [--ref REF] [--input k=v ...]
  mirror-remote-run.sh --repo OWNER/REPO --run-id ID
Options:
  --sha SHA            Commit to attach Check Runs to (default: $GITHUB_SHA)
  --name-prefix TEXT   Optional prefix before scenario name
  --poll-seconds N     Poll interval (default: 5)
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --repo) REMOTE_REPO="$2"; shift 2 ;;
    --workflow) WORKFLOW="$2"; shift 2 ;;
    --run-id) RUN_ID="$2"; shift 2 ;;
    --ref) REF="$2"; shift 2 ;;
    --sha) HEAD_SHA="$2"; shift 2 ;;
    --name-prefix) NAME_PREFIX="$2"; shift 2 ;;
    --poll-seconds) POLL_SECONDS="$2"; shift 2 ;;
    --input) INPUTS+=(-f "$2"); shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown arg: $1" >&2; usage; exit 2 ;;
  esac
done

LOCAL_TOKEN="${GH_TOKEN:-${GITHUB_TOKEN:-}}"
REMOTE_TOKEN="${REMOTE_GH_TOKEN:-$LOCAL_TOKEN}"

[[ -n "$REMOTE_REPO" ]] || { echo "::error::--repo is required"; exit 2; }
[[ -n "$HEAD_SHA" ]] || { echo "::error::--sha or GITHUB_SHA is required"; exit 2; }
[[ -n "$LOCAL_TOKEN" ]] || { echo "::error::GH_TOKEN/GITHUB_TOKEN required for Check Runs"; exit 2; }
[[ -n "$REMOTE_TOKEN" ]] || { echo "::error::REMOTE_GH_TOKEN or GH_TOKEN required for remote repo"; exit 2; }

LOCAL_REPO="${GITHUB_REPOSITORY:?GITHUB_REPOSITORY required}"

remote_gh() {
  GH_TOKEN="$REMOTE_TOKEN" gh "$@"
}

local_gh() {
  GH_TOKEN="$LOCAL_TOKEN" gh "$@"
}

# Map remote job names to oidc-tests-style check titles.
#   "happy_path / happy_path" → "scenario-happy_path"
#   "allow_private_read"      → "action-token-private-allow"
display_name_for_job() {
  local job_name="$1"
  local left right

  case "$job_name" in
    allow_private_read) echo "action-token-private-allow"; return ;;
    deny_private_read) echo "action-token-private-deny"; return ;;
    resolve|summary) echo "$job_name"; return ;;
  esac

  # Reusable workflow job: "foo / foo" or "scenario-foo / foo"
  if [[ "$job_name" == *" / "* ]]; then
    left="${job_name%% / *}"
    right="${job_name#* / }"
    if [[ "$left" == "$right" ]]; then
      echo "scenario-${left}"
      return
    fi
    if [[ "$left" == scenario-* && "$left" == "scenario-${right}" ]]; then
      echo "$left"
      return
    fi
    if [[ "$left" == scenario-* ]]; then
      echo "$left"
      return
    fi
    echo "scenario-${left}"
    return
  fi

  echo "$job_name"
}

check_title() {
  local base
  base=$(display_name_for_job "$1")
  if [[ -n "$NAME_PREFIX" ]]; then
    echo "${NAME_PREFIX} / ${base}"
  else
    echo "$base"
  fi
}

should_skip_job() {
  [[ "$1" =~ $SKIP_JOBS_REGEX ]]
}

if [[ -z "$RUN_ID" ]]; then
  [[ -n "$WORKFLOW" ]] || { echo "::error::--workflow or --run-id is required"; exit 2; }
  dispatched_at=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  remote_gh workflow run "$WORKFLOW" -R "$REMOTE_REPO" --ref "$REF" "${INPUTS[@]+"${INPUTS[@]}"}"
  for _ in $(seq 1 60); do
    RUN_ID=$(
      remote_gh run list -R "$REMOTE_REPO" --workflow "$WORKFLOW" --limit 10 \
        --json databaseId,event,createdAt,status \
      | jq -r --arg t "$dispatched_at" \
        '[.[] | select(.event=="workflow_dispatch" and .createdAt >= $t)] | sort_by(.createdAt) | reverse | .[0].databaseId // empty'
    )
    if [[ -n "${RUN_ID:-}" ]]; then
      break
    fi
    sleep 2
  done
  [[ -n "${RUN_ID:-}" ]] || { echo "::error::Could not find dispatched run for $WORKFLOW"; exit 1; }
fi

REMOTE_URL="https://github.com/$REMOTE_REPO/actions/runs/$RUN_ID"
echo "Mirroring $REMOTE_URL onto $LOCAL_REPO@$HEAD_SHA"
if [[ -n "${GITHUB_OUTPUT:-}" ]]; then
  echo "remote_url=$REMOTE_URL" >> "$GITHUB_OUTPUT"
  echo "run_id=$RUN_ID" >> "$GITHUB_OUTPUT"
fi

declare -A CHECK_IDS=()

upsert_check() {
  local external_id="$1" name="$2" status="$3" conclusion="${4:-}" details_url="${5:-$REMOTE_URL}" output_text="${6:-}"
  local body tmp
  tmp=$(mktemp)
  local output_json='{}'
  if [[ -n "$output_text" ]]; then
    output_json=$(jq -cn --arg title "$name" --arg text "$output_text" '{title:$title, summary:$text}')
  fi

  if [[ -n "${CHECK_IDS[$external_id]:-}" ]]; then
    body=$(jq -cn \
      --arg status "$status" \
      --arg conclusion "$conclusion" \
      --arg details "$details_url" \
      --arg completed "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
      --argjson output "$output_json" \
      '
      {status:$status, details_url:$details}
      + (if ($output|length) > 0 and ($output.title != null) then {output:$output} else {} end)
      + (if $status=="completed" then {conclusion:(if $conclusion=="" then "neutral" else $conclusion end), completed_at:$completed} else {} end)
      ')
    local_gh api --method PATCH "repos/$LOCAL_REPO/check-runs/${CHECK_IDS[$external_id]}" \
      -H "Accept: application/vnd.github+json" --input - <<<"$body" >"$tmp"
  else
    body=$(jq -cn \
      --arg name "$name" \
      --arg sha "$HEAD_SHA" \
      --arg status "$status" \
      --arg conclusion "$conclusion" \
      --arg details "$details_url" \
      --arg external "$external_id" \
      --arg started "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
      --arg completed "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
      --argjson output "$output_json" \
      '
      {
        name:$name,
        head_sha:$sha,
        status:$status,
        external_id:$external,
        details_url:$details,
        started_at:$started
      }
      + (if ($output|length) > 0 and ($output.title != null) then {output:$output} else {} end)
      + (if $status=="completed" then {conclusion:(if $conclusion=="" then "neutral" else $conclusion end), completed_at:$completed} else {} end)
      ')
    local_gh api --method POST "repos/$LOCAL_REPO/check-runs" \
      -H "Accept: application/vnd.github+json" --input - <<<"$body" >"$tmp"
    CHECK_IDS[$external_id]=$(jq -r .id "$tmp")
  fi
  rm -f "$tmp"
}

map_conclusion() {
  case "$1" in
    success) echo success ;;
    failure) echo failure ;;
    cancelled|canceled) echo cancelled ;;
    skipped) echo skipped ;;
    timed_out) echo timed_out ;;
    action_required) echo action_required ;;
    neutral|"") echo neutral ;;
    *) echo neutral ;;
  esac
}

map_status() {
  case "$1" in
    completed) echo completed ;;
    *) echo in_progress ;;
  esac
}

publish_suite_report() {
  local dir
  dir=$(mktemp -d)
  # Best-effort: pull suite report artifact for the same table oidc-tests shows
  if remote_gh run download "$RUN_ID" -R "$REMOTE_REPO" -D "$dir" -n "sanity-tests-report-custom" 2>/dev/null \
    || remote_gh run download "$RUN_ID" -R "$REMOTE_REPO" -D "$dir" -n "sanity-tests-report-preview" 2>/dev/null \
    || remote_gh run download "$RUN_ID" -R "$REMOTE_REPO" -D "$dir" -n "oidc-suite-report-custom" 2>/dev/null \
    || remote_gh run download "$RUN_ID" -R "$REMOTE_REPO" -D "$dir" -n "oidc-suite-report-preview" 2>/dev/null \
    || remote_gh run download "$RUN_ID" -R "$REMOTE_REPO" -D "$dir" 2>/dev/null; then
    local report
    report=$(find "$dir" -name report.json | head -1 || true)
    if [[ -n "$report" && -f "$report" ]]; then
      local md
      md=$(jq -r '
        "### OIDC exchange suite: **\(.status)**",
        "",
        "| Scenario | Status | Duration |",
        "| --- | --- | --- |",
        (.scenarios[] | "| `\(.id)` | \(.status) | \(.duration_ms // 0)ms |"),
        "",
        "Totals: \(.counts.passed) passed, \(.counts.failed) failed, \(.counts.skipped) skipped, \(.counts.total) total.",
        "",
        "Remote run: '"$REMOTE_URL"'"
      ' "$report")
      if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
        printf '%s\n' "$md" >> "$GITHUB_STEP_SUMMARY"
      fi
      upsert_check "remote:$REMOTE_REPO:$RUN_ID:suite-report" "Sanity" completed \
        "$(jq -r 'if .status=="passed" then "success" else "failure" end' "$report")" \
        "$REMOTE_URL" "$md"
      echo "$md"
    fi
  else
    echo "No suite report artifact to download (ok for non-suite workflows)"
  fi
  rm -rf "$dir"
}

while true; do
  view=$(remote_gh run view "$RUN_ID" -R "$REMOTE_REPO" --json status,conclusion,jobs,url)
  run_status=$(jq -r .status <<<"$view")
  run_conclusion=$(jq -r '.conclusion // empty' <<<"$view")
  remote_url=$(jq -r .url <<<"$view")

  while IFS=$'\t' read -r job_id job_name job_status job_conclusion job_url; do
    [[ -n "$job_id" ]] || continue
    should_skip_job "$job_name" && continue
    title=$(check_title "$job_name")
    external="remote:$REMOTE_REPO:$RUN_ID:$job_id"
    st=$(map_status "$job_status")
    # Prefer HTML job URL when gh provides it
    details="${job_url:-$remote_url}"
    if [[ "$st" == completed ]]; then
      upsert_check "$external" "$title" completed "$(map_conclusion "$job_conclusion")" "$details"
    else
      upsert_check "$external" "$title" in_progress "" "$details"
    fi
  done < <(jq -r '.jobs[]? | [.databaseId, .name, .status, (.conclusion // ""), (.url // "")] | @tsv' <<<"$view")

  echo "remote status=$run_status conclusion=${run_conclusion:-?} jobs=$(jq '.jobs|length' <<<"$view")"

  if [[ "$run_status" == completed ]]; then
    final_conclusion=$(map_conclusion "$run_conclusion")
    while IFS=$'\t' read -r job_id job_name _job_status job_conclusion job_url; do
      [[ -n "$job_id" ]] || continue
      should_skip_job "$job_name" && continue
      upsert_check "remote:$REMOTE_REPO:$RUN_ID:$job_id" "$(check_title "$job_name")" completed \
        "$(map_conclusion "$job_conclusion")" "${job_url:-$remote_url}"
    done < <(jq -r '.jobs[]? | [.databaseId, .name, .status, (.conclusion // ""), (.url // "")] | @tsv' <<<"$view")

    publish_suite_report || true

    if [[ -n "${GITHUB_STEP_SUMMARY:-}" ]]; then
      {
        echo "### Remote run"
        echo "- $remote_url"
        echo "- conclusion: \`$final_conclusion\`"
        jq -r '.jobs[]? | select((.name|test("^(resolve|summary)$")|not)) | "- \(.name): \(.conclusion // .status)"' <<<"$view"
      } >> "$GITHUB_STEP_SUMMARY"
    fi

    [[ "$final_conclusion" == success ]]
    exit $?
  fi
  sleep "$POLL_SECONDS"
done
