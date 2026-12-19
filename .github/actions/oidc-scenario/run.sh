#!/usr/bin/env bash
# Run one OIDC exchange scenario against fixture repos (gh-app-tests/*).
# TARGET_REPO is where create_issue / read_contents / cleanup run (not the caller repo).
set -euo pipefail
START_MS=$(date +%s%3N)
OUT_DIR="${GITHUB_WORKSPACE}/test-results/scenarios"
mkdir -p "$OUT_DIR"
RESULT_PATH="$OUT_DIR/${SCENARIO_ID}.json"
ASSERTIONS='[]'
CREATED_ISSUES='[]'
TARGET_REPO="${TARGET_REPO:-${FIXTURE_PRIVATE_REPO:-gh-app-tests/private-repo}}"

add_assert() {
  local id="$1" status="$2" message="$3"
  ASSERTIONS=$(jq -c --arg id "$id" --arg status "$status" --arg message "$message" \
    '. + [{id:$id, status:$status, message:$message}]' <<<"$ASSERTIONS")
  if [ "$status" = failed ]; then
    echo "::error title=${SCENARIO_ID}/${id}::${message}"
  else
    echo "OK ${id}: ${message}"
  fi
}

finish() {
  local status="$1"
  local end_ms duration
  end_ms=$(date +%s%3N)
  duration=$((end_ms - START_MS))
  jq -n \
    --arg id "$SCENARIO_ID" \
    --arg name "$SCENARIO_NAME" \
    --arg status "$status" \
    --argjson duration_ms "$duration" \
    --argjson assertions "$ASSERTIONS" \
    --arg app_id "$APP_ID" \
    --arg endpoint "$TOKEN_ENDPOINT" \
    --arg target_repo "$TARGET_REPO" \
    --arg started_at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
    '{
      id:$id, name:$name, status:$status, duration_ms:$duration_ms, assertions:$assertions,
      labels:{feature:"oidc-token-exchange", layer:"e2e", app_id:$app_id, suite:"oidc-exchange"},
      endpoint:$endpoint, target_repo:$target_repo, finished_at:$started_at
    }' > "$RESULT_PATH"
  echo "status=$status" >> "$GITHUB_OUTPUT"
  echo "result_path=$RESULT_PATH" >> "$GITHUB_OUTPUT"
  [ "$status" = passed ]
}

subject_token=$(curl -fsS -G "$ACTIONS_ID_TOKEN_REQUEST_URL" \
  --data-urlencode "audience=$AUDIENCE" \
  -H "Authorization: bearer $ACTIONS_ID_TOKEN_REQUEST_TOKEN" | jq -r '.value')
echo "::add-mask::$subject_token"
echo "$subject_token" | cut -d. -f2 | tr '_-' '/+' | awk '{while(length($0)%4){$0=$0"="} print}' | base64 -d 2>/dev/null \
  | jq '{sub,repository,repository_id,job_workflow_ref,workflow_ref,ref,aud,iss}' || true

form=(
  --data-urlencode 'grant_type=urn:ietf:params:oauth:grant-type:token-exchange'
  --data-urlencode "subject_token=$subject_token"
  --data-urlencode 'subject_token_type=urn:ietf:params:oauth:token-type:id_token'
  --data-urlencode "audience=$AUDIENCE"
  --data-urlencode "app_id=$APP_ID"
)
if [ -n "${REQUEST_PERMISSIONS}" ]; then
  form+=(--data-urlencode "permissions=$REQUEST_PERMISSIONS")
fi
if [ -n "${INSTALLATION_ID:-}" ]; then
  form+=(--data-urlencode "installation_id=$INSTALLATION_ID")
fi

bypass_headers=()
if [ -n "${VERCEL_AUTOMATION_BYPASS_SECRET:-}" ]; then
  bypass_headers=(-H "x-vercel-protection-bypass: $VERCEL_AUTOMATION_BYPASS_SECRET")
fi
# Follow redirects (prod manager → store)
response=$(curl -sS -L -X POST "$TOKEN_ENDPOINT" \
  "${bypass_headers[@]}" \
  "${form[@]}")
echo "$response" | jq '{error, error_description, token_type, expires_in, scope}'

error=$(echo "$response" | jq -r '.error // empty')
access_token=$(echo "$response" | jq -r '.access_token // empty')
scope=$(echo "$response" | jq -r '.scope // empty')

if [ "$EXPECT_EXCHANGE" = success ]; then
  if [ -n "$access_token" ]; then
    add_assert exchange_success passed "token issued"
    echo "::add-mask::$access_token"
  else
    add_assert exchange_success failed "expected success, got error=${error:-none} desc=$(echo "$response" | jq -r '.error_description // empty')"
    finish failed || exit 1
  fi
  if [ -n "$EXPECT_SCOPE" ]; then
    if [ "$scope" = "$EXPECT_SCOPE" ]; then
      add_assert scope_matches passed "scope=$scope"
    else
      add_assert scope_matches failed "got '$scope', expected '$EXPECT_SCOPE'"
    fi
  fi
else
  if [ -z "$access_token" ] && [ -n "$error" ]; then
    if [ -n "$EXPECT_ERROR" ] && [ "$error" != "$EXPECT_ERROR" ]; then
      add_assert exchange_denied failed "expected error=$EXPECT_ERROR, got $error"
    else
      add_assert exchange_denied passed "error=$error"
    fi
    finish "$(jq -r 'map(select(.status=="failed")) | if length>0 then "failed" else "passed" end' <<<"$ASSERTIONS")" || exit 1
  else
    add_assert exchange_denied failed "expected failure, but token was issued"
    finish failed || exit 1
  fi
fi

run_action() {
  local kind="$1" expect="$2" id="$3"
  local code=0 out=""
  case "$kind" in
    none) return 0 ;;
    create_issue)
      set +e
      out=$(GH_TOKEN="$access_token" gh api "repos/$TARGET_REPO/issues" \
        -f title="oidc-tests ${SCENARIO_ID}" -f body="scenario ${SCENARIO_ID} from $GITHUB_REPOSITORY" 2>&1)
      code=$?
      set -e
      if [ $code -eq 0 ]; then
        issue_number=$(echo "$out" | jq -r '.number // empty')
        if [ -n "$issue_number" ]; then
          CREATED_ISSUES=$(jq -c --argjson n "$issue_number" '. + [$n]' <<<"$CREATED_ISSUES")
          echo "created issue #$issue_number on $TARGET_REPO"
        fi
      fi
      ;;
    cleanup_open_issues)
      set +e
      out=$(GH_TOKEN="$access_token" gh api "repos/$TARGET_REPO/issues?state=open&per_page=100" \
        --jq '[.[] | select(.title | startswith("oidc-tests ")) | .number]' 2>&1)
      code=$?
      set -e
      if [ $code -eq 0 ]; then
        closed=0
        for n in $(echo "$out" | jq -r '.[]'); do
          set +e
          GH_TOKEN="$access_token" gh api -X PATCH "repos/$TARGET_REPO/issues/$n" -f state=closed >/dev/null 2>&1
          c=$?
          set -e
          if [ $c -eq 0 ]; then closed=$((closed+1)); else code=1; out="failed closing #$n"; break; fi
        done
        out="closed $closed leftover issue(s) on $TARGET_REPO"
      fi
      ;;
    read_metadata)
      set +e
      out=$(GH_TOKEN="$access_token" gh api "repos/$TARGET_REPO" --jq .full_name 2>&1)
      code=$?
      set -e
      ;;
    read_contents)
      set +e
      out=$(GH_TOKEN="$access_token" gh api "repos/$TARGET_REPO/contents/README.md" --jq .name 2>&1)
      code=$?
      set -e
      ;;
    read_other_repo)
      set +e
      out=$(GH_TOKEN="$access_token" gh api "repos/${OTHER_REPO}" --jq .full_name 2>&1)
      code=$?
      set -e
      ;;
    read_public_contents)
      set +e
      out=$(GH_TOKEN="$access_token" gh api "repos/${PUBLIC_REPO:-gh-app-tests/public-repo}/contents/README.md" --jq .name 2>&1)
      code=$?
      set -e
      ;;
    *) add_assert "$id" failed "unknown action $kind"; return ;;
  esac
  if [ "$expect" = success ]; then
    if [ $code -eq 0 ]; then add_assert "$id" passed "ok"; else add_assert "$id" failed "$out"; fi
  else
    if [ $code -ne 0 ]; then add_assert "$id" passed "correctly denied"; else add_assert "$id" failed "unexpectedly succeeded: $out"; fi
  fi
}

IFS=',' read -r -a _allow_actions <<<"${ALLOW_ACTION}"
for _a in "${_allow_actions[@]}"; do
  _a=$(echo "$_a" | xargs)
  [ -z "$_a" ] && continue
  run_action "$_a" success "allow_${_a}"
done
IFS=',' read -r -a _deny_actions <<<"${DENY_ACTION}"
for _a in "${_deny_actions[@]}"; do
  _a=$(echo "$_a" | xargs)
  [ -z "$_a" ] && continue
  run_action "$_a" failure "deny_${_a}"
done

if [ "$(jq 'length' <<<"$CREATED_ISSUES")" -gt 0 ] && [ -n "${access_token:-}" ]; then
  for n in $(jq -r '.[]' <<<"$CREATED_ISSUES"); do
    set +e
    cout=$(GH_TOKEN="$access_token" gh api -X PATCH "repos/$TARGET_REPO/issues/$n" -f state=closed 2>&1)
    ccode=$?
    set -e
    if [ $ccode -eq 0 ]; then
      add_assert "cleanup_close_issue_$n" passed "closed #$n"
    else
      add_assert "cleanup_close_issue_$n" failed "$cout"
    fi
  done
fi

final=$(jq -r 'map(select(.status=="failed")) | if length>0 then "failed" else "passed" end' <<<"$ASSERTIONS")
finish "$final" || exit 1
