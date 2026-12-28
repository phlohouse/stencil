from __future__ import annotations

import ast
import re
from typing import Any

from .errors import StencilError
from .schema import FieldDef


_FIELD_REF_RE = re.compile(r"\{(\w+)\}")


def get_computed_fields(fields: dict[str, FieldDef]) -> dict[str, FieldDef]:
    """Return only the computed fields from a field dict."""
    return {name: f for name, f in fields.items() if f.is_computed}


def resolve_computed(
    computed_fields: dict[str, FieldDef],
    extracted_values: dict[str, Any],
    errors: dict[str, StencilError] | None = None,
) -> dict[str, Any]:
    """Evaluate computed fields in dependency order and return their values.

    With ``errors``, a field that cannot be computed is recorded there and left out.
    """
    order = _topological_sort(computed_fields)
    all_values = dict(extracted_values)
    results: dict[str, Any] = {}

    for name in order:
        field_def = computed_fields[name]
        try:
            value = _evaluate(field_def.computed, all_values)
        except StencilError as error:
            if errors is None:
                raise
            errors[name] = error
            continue
        all_values[name] = value
        results[name] = value

    return results


def get_field_references(expression: str) -> list[str]:
    """Extract field references like {field_name} from an expression."""
    return _FIELD_REF_RE.findall(expression)


def _topological_sort(computed_fields: dict[str, FieldDef]) -> list[str]:
    """Sort computed fields by dependency order."""
    deps: dict[str, set[str]] = {}
    for name, field_def in computed_fields.items():
        refs = set(get_field_references(field_def.computed))
        deps[name] = refs & set(computed_fields.keys())

    visited: set[str] = set()
    order: list[str] = []
    visiting: set[str] = set()

    def visit(name: str) -> None:
        if name in visited:
            return
        if name in visiting:
            raise ValueError(f"Circular dependency detected involving '{name}'")
        visiting.add(name)
        for dep in deps.get(name, set()):
            visit(dep)
        visiting.discard(name)
        visited.add(name)
        order.append(name)

    for name in computed_fields:
        visit(name)

    return order


def _is_interpolation(expression: str) -> bool:
    """Check if expression is pure string interpolation (no operators outside refs).

    Returns True when the text between {field} references is only whitespace,
    e.g. "{first_name} {last_name}" — but NOT "{weight} / ({height} ** 2)".
    """
    stripped = _FIELD_REF_RE.sub("", expression)
    # Must have some literal text (spaces) AND only whitespace characters
    return len(stripped) > 0 and stripped.isspace()


# Expressions come from a schema file, so they are parsed to an AST and checked
# against a whitelist before being compiled. Field values are never spliced into
# the source: each `{name}` becomes a placeholder variable bound to the real value.
_MAX_EXPONENT = 10_000
_MAX_REPEAT = 100_000

# Attributes that are reachable without a leading underscore but let an
# expression escape (str.format can walk attributes of its arguments).
_BLOCKED_ATTRS = frozenset({"format", "format_map", "mro"})


def _safe_pow(base: Any, exp: Any, mod: Any = None) -> Any:
    if mod is None and isinstance(exp, (int, float)) and not isinstance(exp, bool):
        if abs(exp) > _MAX_EXPONENT:
            raise ValueError(f"exponent too large (max {_MAX_EXPONENT})")
    return pow(base, exp) if mod is None else pow(base, exp, mod)


def _safe_mul(a: Any, b: Any) -> Any:
    for seq, n in ((a, b), (b, a)):
        if isinstance(seq, (str, bytes, list, tuple)) and isinstance(n, int):
            if len(seq) * n > _MAX_REPEAT:
                raise ValueError(f"repetition too large (max {_MAX_REPEAT})")
    return a * b


_HELPERS: dict[str, Any] = {
    "abs": abs,
    "all": all,
    "any": any,
    "bool": bool,
    "float": float,
    "int": int,
    "len": len,
    "max": max,
    "min": min,
    "pow": _safe_pow,
    "round": round,
    "sorted": sorted,
    "str": str,
    "sum": sum,
}

def _limited_import(name: str, *args: Any, **kwargs: Any) -> Any:
    # datetime.strftime/strptime import these lazily from C code. Expressions
    # cannot reference `__import__` themselves (names are whitelisted).
    if name not in ("time", "_strptime", "datetime"):
        raise ImportError(f"import of '{name}' is not allowed")
    return __import__(name, *args, **kwargs)


_SAFE_GLOBALS: dict[str, Any] = {"__builtins__": {"__import__": _limited_import}}

_ALLOWED_NODES = (
    ast.Expression, ast.Constant, ast.Name, ast.Load,
    ast.BinOp, ast.UnaryOp, ast.BoolOp, ast.Compare, ast.IfExp,
    ast.Add, ast.Sub, ast.Mult, ast.Div, ast.FloorDiv, ast.Mod, ast.Pow,
    ast.UAdd, ast.USub, ast.Not, ast.And, ast.Or,
    ast.Eq, ast.NotEq, ast.Lt, ast.LtE, ast.Gt, ast.GtE,
    ast.In, ast.NotIn, ast.Is, ast.IsNot,
    ast.Tuple, ast.List, ast.Set, ast.Dict,
    ast.Subscript, ast.Slice, ast.Attribute, ast.Call, ast.keyword,
)


def _validate(tree: ast.AST, allowed_names: set[str]) -> None:
    for node in ast.walk(tree):
        if not isinstance(node, _ALLOWED_NODES):
            raise ValueError(f"{type(node).__name__} is not allowed")
        if isinstance(node, ast.Name):
            if node.id not in allowed_names and node.id not in _HELPERS:
                raise ValueError(f"name '{node.id}' is not allowed")
        elif isinstance(node, ast.Attribute):
            if node.attr.startswith("_") or node.attr in _BLOCKED_ATTRS:
                raise ValueError(f"attribute '{node.attr}' is not allowed")
        elif isinstance(node, ast.Call):
            f = node.func
            if isinstance(f, ast.Name):
                if f.id not in _HELPERS:
                    raise ValueError(f"call to '{f.id}' is not allowed")
            elif not isinstance(f, ast.Attribute):
                raise ValueError("only helper functions and methods may be called")
            if any(isinstance(a, ast.Starred) for a in node.args):
                raise ValueError("star-arguments are not allowed")
            if any(k.arg is None for k in node.keywords):
                raise ValueError("** arguments are not allowed")


class _Guard(ast.NodeTransformer):
    """Route `**` and `*` through size-limited helpers."""

    def visit_BinOp(self, node: ast.BinOp) -> ast.AST:
        self.generic_visit(node)
        name = {ast.Pow: "_safe_pow", ast.Mult: "_safe_mul"}.get(type(node.op))
        if name is None:
            return node
        call = ast.Call(
            func=ast.Name(id=name, ctx=ast.Load()), args=[node.left, node.right], keywords=[]
        )
        return ast.copy_location(call, node)


def _evaluate(expression: str, values: dict[str, Any]) -> Any:
    """Evaluate a computed expression with {field_name} substitutions."""
    if _is_interpolation(expression):
        def str_replacer(match: re.Match) -> str:
            field_name = match.group(1)
            val = values.get(field_name)
            return str(val) if val is not None else ""
        return _FIELD_REF_RE.sub(str_replacer, expression)

    variables: dict[str, Any] = {}

    def replacer(match: re.Match) -> str:
        field_name = match.group(1)
        var = f"v_{field_name}"
        variables[var] = values.get(field_name)
        return var

    code = _FIELD_REF_RE.sub(replacer, expression)

    try:
        tree = ast.parse(code.strip(), mode="eval")
        _validate(tree, set(variables))
        tree = ast.fix_missing_locations(_Guard().visit(tree))
        compiled = compile(tree, "<computed>", "eval")
        env = {**_SAFE_GLOBALS, **_HELPERS, "_safe_pow": _safe_pow, "_safe_mul": _safe_mul}
        return eval(compiled, env, variables)  # noqa: S307 — AST whitelisted, no builtins
    except Exception as exc:
        raise StencilError(f"Failed to evaluate computed expression '{expression}': {exc}") from exc
