"""Every surface wrapper must call its endpoint function with arguments that
bind to that function's real signature.

Regression guard for the 2026-08 bug where approvals.list_planning_units
gained required `scenario`/`version` parameters but the MCP, OpenAPI and
Open WebUI wrappers kept calling it without them -- a TypeError at runtime
that no round-trip test exercised. This check is static (AST + inspect),
so it covers every wrapper, including ones with no round-trip test.
"""

import ast
import importlib
import inspect
from pathlib import Path

import pytest

PKG_DIR = Path(__file__).resolve().parents[2] / "src" / "nspb_rest_toolkit"
SURFACES = ["mcp_server.py", "openapi_server.py", "openwebui_tool.py", "version_manager_api.py"]


def _endpoint_aliases(tree: ast.Module) -> dict[str, str]:
    """Map local alias -> endpoints module name, e.g. ep_approvals -> approvals."""
    aliases: dict[str, str] = {}
    for node in ast.walk(tree):
        if isinstance(node, ast.ImportFrom) and node.module and node.module.endswith("endpoints"):
            for a in node.names:
                aliases[a.asname or a.name] = a.name
    return aliases


def _calls(surface: str):
    path = PKG_DIR / surface
    if not path.exists():
        return []
    tree = ast.parse(path.read_text(encoding="utf-8"))
    aliases = _endpoint_aliases(tree)
    found = []
    for node in ast.walk(tree):
        if (
            isinstance(node, ast.Call)
            and isinstance(node.func, ast.Attribute)
            and isinstance(node.func.value, ast.Name)
            and node.func.value.id in aliases
        ):
            found.append((surface, aliases[node.func.value.id], node.func.attr, node))
    return found


ALL_CALLS = [c for s in SURFACES for c in _calls(s)]


def test_surfaces_call_endpoints_at_all():
    assert len(ALL_CALLS) >= 60


@pytest.mark.parametrize(
    "surface,module,func,node",
    ALL_CALLS,
    ids=[f"{s}:{node.lineno}:{m}.{f}" for s, m, f, node in ALL_CALLS],
)
def test_wrapper_call_binds_to_endpoint_signature(surface, module, func, node):
    mod = importlib.import_module(f"nspb_rest_toolkit.endpoints.{module}")
    target = getattr(mod, func, None)
    assert target is not None, f"{surface}:{node.lineno} calls missing {module}.{func}"
    if any(isinstance(a, ast.Starred) for a in node.args) or any(k.arg is None for k in node.keywords):
        pytest.skip("uses *args/**kwargs; cannot bind statically")
    args = [object()] * len(node.args)
    kwargs = {k.arg: object() for k in node.keywords}
    try:
        inspect.signature(target).bind(*args, **kwargs)
    except TypeError as exc:
        pytest.fail(f"{surface}:{node.lineno} {module}.{func}{inspect.signature(target)}: {exc}")
