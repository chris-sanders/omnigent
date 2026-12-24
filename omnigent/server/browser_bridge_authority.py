"""Who may use the embedded-browser action bridge.

The bridge has two ends. A session's bound runner requests an action after its
own policy evaluation, and the session owner's desktop app claims and resolves
it in that owner's browser. Each end accepts only the caller that holds it:
requests from the session's bound runner, and claims and results from the
session owner.
"""

from __future__ import annotations

from functools import lru_cache
from typing import Protocol

from fastapi import Request
from opentelemetry import metrics as otel_metrics
from opentelemetry.util.types import Attributes

from omnigent.runner.identity import RUNNER_TUNNEL_TOKEN_HEADER, token_bound_runner_id
from omnigent.runtime.telemetry import telemetry_guarded
from omnigent.server.auth import AuthProvider, local_single_user_enabled
from omnigent.server.routes._auth_helpers import is_session_owner
from omnigent.stores.conversation_store import Conversation
from omnigent.stores.permission_store import PermissionStore

_OTEL_METER_NAME = "omnigent.browser_bridge"
UNAUTHORIZED_CALLERS_METRIC_NAME = "omnigent.browser_bridge.unauthorized_callers"

ROUTE_ACTION_REQUEST = "action_request"
ROUTE_ACTION_CLAIM = "action_claim"
ROUTE_ACTION_RESULT = "action_result"


class _CounterLike(Protocol):
    """Subset of the OpenTelemetry counter API used here."""

    def add(self, amount: int | float, attributes: Attributes = None) -> None:
        """Add a value with optional metric attributes."""


@lru_cache(maxsize=1)
def _unauthorized_callers() -> _CounterLike:
    return otel_metrics.get_meter(_OTEL_METER_NAME).create_counter(
        UNAUTHORIZED_CALLERS_METRIC_NAME,
        unit="{request}",
        description=(
            "Browser bridge requests refused because the caller is not the session's bound "
            "runner (action_request) or its owner (action_claim, action_result), by route."
        ),
    )


@telemetry_guarded
def record_unauthorized_caller(route: str) -> None:
    """Count one bridge request refused for a caller without the route's authority.

    :param route: One of the ``ROUTE_*`` constants.
    """
    _unauthorized_callers().add(1, {"route": route})


def is_bound_runner(request: Request, conversation: Conversation | None) -> bool:
    """Whether *request* carries the tunnel token of the runner bound to *conversation*."""
    token = (request.headers.get(RUNNER_TUNNEL_TOKEN_HEADER) or "").strip()
    if not token or conversation is None:
        return False
    runner_id = conversation.runner_id
    return isinstance(runner_id, str) and token_bound_runner_id(token) == runner_id


def is_owner(
    user_id: str | None,
    conversation: Conversation | None,
    *,
    auth_provider: AuthProvider | None,
    permission_store: PermissionStore | None,
) -> bool:
    """Whether *user_id* owns the session *conversation* (its root's owner).

    A server with no permission store, or in local single-user mode, has one user
    and no collaborators, so every caller is the owner.
    """
    if permission_store is None or local_single_user_enabled():
        return True
    if conversation is None:
        return False
    return is_session_owner(
        user_id,
        conversation,
        auth_provider=auth_provider,
        permission_store=permission_store,
    )
