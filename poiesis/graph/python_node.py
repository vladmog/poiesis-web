"""Bounded Python for whole-tree components, sharing Studio's graph operations."""

import ast

from .. import variables
from .model import CATALOG, Data


def run(code, inputs, operation):
    functions = {}
    budget = 2048

    def wrap(value):
        if isinstance(value, Data):
            return value
        value = variables.checked(value)
        return Data.single("text" if isinstance(value, str) else "number", [value])

    def scalar(value):
        if not isinstance(value, Data):
            return value
        items = value.items()
        if len(items) != 1 or value.kind not in ("text", "number"):
            raise ValueError(
                "Arithmetic needs one scalar. Use a tree operation for collections"
            )
        return items[0]

    ports = {
        "flatten": ["data"],
        "graft": ["data"],
        "simplify": ["data"],
        "merge": ["a", "b"],
        "move": ["ink", "x", "y"],
        "copies": ["ink", "count", "x", "y"],
        "split": ["ink", "cutters"],
        "item": ["data", "index"],
        "branch": ["data", "index"],
    }

    def expression(n, env, depth):
        nonlocal budget
        budget -= 1
        if depth > 24 or budget < 0:
            raise ValueError("Python component exceeded its evaluation limit")
        if isinstance(n, ast.Name):
            if n.id not in env:
                raise ValueError(f"Unknown input {n.id}")
            return env[n.id]
        if isinstance(n, ast.Call) and isinstance(n.func, ast.Name) and not n.keywords:
            name = n.func.id
            if name in ports or name in functions:
                args = [expression(a, env, depth + 1) for a in n.args]
                if name in ports:
                    keys = ports[name]
                    if len(args) != len(keys):
                        raise ValueError(f"{name} expects {len(keys)} arguments")
                    values = dict(zip(keys, map(wrap, args)))
                    for key, v in values.items():
                        expected = CATALOG[name].inputs[key]
                        if expected != "any" and expected != v.kind:
                            raise ValueError(f"{name}: {key} requires {expected}")
                    result = operation(name, {}, values, None)
                    if (
                        len(result.branches) > 250_000
                        or sum(len(xs) for _, xs in result.branches) > 250_000
                    ):
                        raise ValueError("Python component tree limit exceeded")
                    return result
                fn = functions[name]
                if len(fn.args.args) != len(args):
                    raise ValueError(f"Wrong argument count for {name}")
                local = {**env, **dict(zip((a.arg for a in fn.args.args), args))}
                return block(fn.body, local, depth + 1)
        return variables.scalar(
            n, lambda child: scalar(expression(child, env, depth + 1))
        )

    def block(body, env, depth):
        for pos, line in enumerate(body):
            if isinstance(line, ast.FunctionDef) and depth == 0:
                if (
                    line.decorator_list
                    or line.args.defaults
                    or line.args.vararg
                    or line.args.kwarg
                    or line.args.kwonlyargs
                    or line.args.posonlyargs
                ):
                    raise ValueError("Use positional function parameters")
                functions[line.name] = line
            elif (
                isinstance(line, ast.Assign)
                and len(line.targets) == 1
                and isinstance(line.targets[0], ast.Name)
            ):
                env[line.targets[0].id] = expression(line.value, env, depth)
            elif (
                isinstance(line, ast.Return)
                and depth > 0
                or isinstance(line, ast.Expr)
                and pos == len(body) - 1
            ):
                return expression(line.value, env, depth)
            else:
                raise ValueError(
                    "Use a named function, a local assignment or a final expression"
                )
        raise ValueError("End with a result")

    try:
        tree = ast.parse(code)
        if sum(1 for _ in ast.walk(tree)) > 800:
            raise ValueError("Python component is too long")
        return wrap(block(tree.body, dict(inputs), 0))
    except (SyntaxError, ArithmeticError, RecursionError) as exc:
        raise ValueError(str(exc)) from exc
