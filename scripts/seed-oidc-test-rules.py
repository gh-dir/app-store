#!/usr/bin/env python3
"""Upsert preview/prod workflow_rules for in-repo oidc scenarios (app 6286622).

Usage:
  DATABASE_URL=postgres://... python3 scripts/seed-oidc-test-rules.py
"""
from __future__ import annotations

import json
import os
import sys
from datetime import datetime, timezone

import psycopg

APP_ID = "6286622"
META_APP = "6220512"
CREATED_BY = "seed-oidc-test-rules"

# din-vin/app-store
CALLER_REPO_ID = "1496296225"
# fixtures
PRIVATE_ID = "1502750323"
RESTRICTED_ID = "1502750374"
PUBLIC_ID = "1502750412"

REPO = "din-vin/app-store"


def ref(workflow_file: str) -> str:
    return f"{REPO}/.github/workflows/{workflow_file}@**"


# repository_ids = caller repos allowed to run the workflow (app-store).
# repositories     = installation repos the issued token may access (fixtures).
RULES = [
    {
        "job_workflow_ref": ref("scenario-happy-path.yml"),
        "repositories": ["private-repo"],
        "repository_ids": [CALLER_REPO_ID],
        "permissions": {"contents": "write", "issues": "write", "metadata": "read"},
        "all_permissions": False,
        "callers": "owner",
    },
    {
        "job_workflow_ref": ref("scenario-cleanup-issues.yml"),
        "repositories": ["private-repo"],
        "repository_ids": [CALLER_REPO_ID],
        "permissions": {"contents": "write", "issues": "write", "metadata": "read"},
        "all_permissions": False,
        "callers": "owner",
    },
    {
        "job_workflow_ref": ref("scenario-restrict-permissions.yml"),
        "repositories": ["private-repo"],
        "repository_ids": [CALLER_REPO_ID],
        "permissions": {"metadata": "read"},
        "all_permissions": False,
        "callers": "owner",
    },
    {
        "job_workflow_ref": ref("scenario-restrict-repo.yml"),
        "repositories": ["private-repo"],
        "repository_ids": [CALLER_REPO_ID],
        "permissions": {"contents": "read", "metadata": "read"},
        "all_permissions": False,
        "callers": "owner",
    },
    {
        "job_workflow_ref": ref("scenario-cross-repo-allow.yml"),
        "repositories": ["private-repo", "restricted-repo"],
        "repository_ids": [CALLER_REPO_ID],
        "permissions": {"contents": "read", "metadata": "read"},
        "all_permissions": False,
        "callers": "owner",
    },
    {
        "job_workflow_ref": ref("scenario-sudo-mode.yml"),
        "repositories": ["private-repo", "restricted-repo"],
        "repository_ids": [CALLER_REPO_ID],
        "permissions": {},
        "all_permissions": True,
        "callers": "owner",
    },
    # composite actions/token contents probe (6286622)
    {
        "job_workflow_ref": ref("scenario-actions-token.yml"),
        "repositories": ["private-repo"],
        "repository_ids": [CALLER_REPO_ID],
        "permissions": {"contents": "read", "metadata": "read"},
        "all_permissions": False,
        "callers": "owner",
        "app_id": APP_ID,
    },
    # composite actions/token + actions/cli metadata (6220512)
    {
        "job_workflow_ref": ref("scenario-actions-token.yml"),
        "repositories": ["app-store"],
        "repository_ids": [CALLER_REPO_ID],
        "permissions": {"metadata": "read"},
        "all_permissions": False,
        "callers": "owner",
        "app_id": META_APP,
    },
    {
        "job_workflow_ref": ref("scenario-actions-cli.yml"),
        "repositories": ["app-store"],
        "repository_ids": [CALLER_REPO_ID],
        "permissions": {"metadata": "read"},
        "all_permissions": False,
        "callers": "owner",
        "app_id": META_APP,
    },
    {
        "job_workflow_ref": ref("release.yml"),
        "repositories": ["app-store"],
        "repository_ids": [CALLER_REPO_ID],
        "permissions": {"metadata": "read"},
        "all_permissions": False,
        "callers": "owner",
        "app_id": META_APP,
    },
]


def upsert(conn, rule: dict) -> None:
    app_id = rule.get("app_id", APP_ID)
    now = datetime.now(timezone.utc)
    with conn.cursor() as cur:
        cur.execute(
            """
            INSERT INTO workflow_rules (
              app_id, job_workflow_ref, repository_ids, repositories, permissions,
              all_permissions, installations, callers, created_by, created_at, updated_at
            ) VALUES (
              %(app_id)s, %(ref)s, %(repository_ids)s::jsonb, %(repositories)s::jsonb, %(permissions)s::jsonb,
              %(all_permissions)s, %(installations)s::jsonb, %(callers)s::jsonb, %(created_by)s, %(now)s, %(now)s
            )
            ON CONFLICT (app_id, job_workflow_ref) DO UPDATE SET
              repository_ids = EXCLUDED.repository_ids,
              repositories = EXCLUDED.repositories,
              permissions = EXCLUDED.permissions,
              all_permissions = EXCLUDED.all_permissions,
              installations = EXCLUDED.installations,
              callers = EXCLUDED.callers,
              updated_at = EXCLUDED.updated_at
            """,
            {
                "app_id": app_id,
                "ref": rule["job_workflow_ref"],
                "repository_ids": json.dumps(rule["repository_ids"]),
                "repositories": json.dumps(rule["repositories"]),
                "permissions": json.dumps(rule["permissions"]),
                "all_permissions": rule["all_permissions"],
                "installations": json.dumps(
                    rule["installations"]
                    if "installations" in rule
                    else (["gh-app-tests"] if app_id == APP_ID else "own")
                ),
                "callers": json.dumps(rule["callers"]),
                "created_by": CREATED_BY,
                "now": now,
            },
        )
    print("upserted", app_id, rule["job_workflow_ref"])


def main() -> int:
    url = os.environ.get("DATABASE_URL") or os.environ.get("POSTGRES_URL")
    if not url:
        print("DATABASE_URL required", file=sys.stderr)
        return 2
    with psycopg.connect(url) as conn:
        for rule in RULES:
            upsert(conn, rule)
        conn.commit()
    print("done", len(RULES), "rules")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
