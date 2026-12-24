"""A Factory Team badge stays cleared while an answered prompt's count is late."""

from __future__ import annotations

import os
import re
import uuid
from collections.abc import Iterator
from pathlib import Path

import httpx
import pytest
from playwright.sync_api import Page, expect

from omnigent.factory.identity_store import SqlAlchemyProjectIdentityStore
from omnigent.stores.conversation_store import PROJECT_IDENTITY_LABEL_KEY
from omnigent.stores.conversation_store.sqlalchemy_store import SqlAlchemyConversationStore
from tests._helpers.compat import compat_server_cwd, server_executable, server_pythonpath
from tests._helpers.live_server import isolated_local_server
from tests._helpers.session import post_session_bundle
from tests.e2e_ui.approvals.test_answered_prompt_tag_hold import (
    _PROMPT_TIMEOUT_MS,
    _RESOLVE_URL,
    _assert_parked_prompt_finished,
    _assert_stays_hidden,
    _HeldUpdates,
    _park_prompt,
    _pending_card,
)
from tests.e2e_ui.conftest import _BUILD_OUTPUT, _REPO_ROOT, _build_hello_world_bundle


@pytest.fixture(scope="module")
def factory_server(
    built_spa: None, tmp_path_factory: pytest.TempPathFactory
) -> Iterator[tuple[str, str]]:
    """Run a separate Factory-enabled server with an isolated database."""
    root = tmp_path_factory.mktemp("factory_answer_server")
    with isolated_local_server(
        root,
        env={
            "OMNIGENT_FEATURES": "factory,project_kanban",
            "OMNIGENT_WEB_UI_DIST": str(_BUILD_OUTPUT),
            "PYTHONPATH": server_pythonpath(_REPO_ROOT),
        },
        executable=server_executable(),
        cwd=compat_server_cwd(),
        health_timeout=180,
    ) as base_url:
        yield base_url, f"sqlite:///{root / 'chat.db'}"


@pytest.mark.browser_context_args(viewport={"width": 1600, "height": 1000})
@pytest.mark.timeout(180)
def test_factory_team_answer_stays_clear_while_session_updates_are_delayed(
    page: Page, factory_server: tuple[str, str]
) -> None:
    base_url, db_uri = factory_server
    name = f"factory-{uuid.uuid4().hex[:6]}"
    project = httpx.post(
        f"{base_url}/v1/projects",
        json={"name": name, "config": {"host_type": "managed"}},
        timeout=30,
    )
    project.raise_for_status()
    project_id = project.json()["id"]
    httpx.put(
        f"{base_url}/v1/projects/{project_id}/factory", json={"enabled": True}, timeout=30
    ).raise_for_status()
    identity = httpx.post(
        f"{base_url}/v1/projects/{project_id}/identities",
        json={"name": "Designer", "instructions": "Design changes."},
        timeout=60,
    )
    identity.raise_for_status()
    identity_id = identity.json()["id"]
    created = post_session_bundle(
        httpx.post, f"{base_url}/v1/sessions", _build_hello_world_bundle(), timeout=30
    )
    created.raise_for_status()
    session_id = created.json()["session_id"]
    httpx.patch(
        f"{base_url}/v1/sessions/{session_id}",
        json={"project_id": project_id},
        timeout=30,
    ).raise_for_status()
    # The role label and binding are server-owned, not writable through session PATCH.
    SqlAlchemyConversationStore(db_uri).set_labels(
        session_id, {PROJECT_IDENTITY_LABEL_KEY: identity_id}
    )
    assert SqlAlchemyProjectIdentityStore(db_uri).set_active_session(
        project_id, identity_id, session_id
    )

    updates = _HeldUpdates(page)
    page.goto(f"{base_url}/projects/{name}?projectId={project_id}&tool=team")
    team = page.get_by_role("tabpanel", name="Team")
    member = team.get_by_role("link", name="Designer")
    expect(member).to_be_visible(timeout=60_000)
    answered, outcome = _park_prompt(base_url, session_id)
    badge = member.locator('[data-testid="session-state-badge"][data-state="awaiting"]')
    expect(badge).to_be_visible(timeout=_PROMPT_TIMEOUT_MS)
    if screenshot := os.environ.get("FACTORY_ANSWER_HOLD_SCREENSHOT"):
        path = Path(screenshot)
        page.screenshot(path=path.with_stem(f"{path.stem}-pending"))
    member.click()
    expect(_pending_card(page)).to_be_visible(timeout=_PROMPT_TIMEOUT_MS)

    updates.hold()
    with page.expect_response(_RESOLVE_URL) as resolved:
        _pending_card(page).get_by_role("button", name="Approve", exact=True).click()
    assert resolved.value.ok
    page.get_by_role("complementary", name="Designer chat").get_by_role(
        "button", name="Close panel"
    ).click()
    page.get_by_role("tab", name=re.compile(r"^Team")).click()
    expect(team).to_be_visible(timeout=10_000)
    page.wait_for_timeout(500)
    if screenshot := os.environ.get("FACTORY_ANSWER_HOLD_SCREENSHOT"):
        page.screenshot(path=Path(screenshot))
    expect(badge).to_have_count(0, timeout=3_000)
    _assert_stays_hidden(badge, 12_000, "Factory Team showed an answered prompt")
    assert updates.held_count_for(session_id) == 0
    updates.release()
    expect(badge).to_have_count(0)
    _assert_parked_prompt_finished(answered, outcome)
