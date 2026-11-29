"""Match a Minecraft version against the ranges mod jars declare.

Fabric uses expressions such as ``>=1.20 <1.21`` or ``^1.20.1``; Forge and
NeoForge use Maven style ranges such as ``[1.20,1.21)``. This module covers
the forms that actually appear in mod metadata and treats anything it cannot
parse as compatible, so a broken range never turns into a false conflict.
"""

import re

_OPERATORS = (">=", "<=", "!=", "==", ">", "<", "=", "^", "~")
_PLAIN = re.compile(r"^[0-9][0-9a-zA-Z.\-_+]*$")


def _nums(text):
    return tuple(int(part) for part in re.findall(r"\d+", str(text)))


def _cmp(left, right):
    size = max(len(left), len(right))
    padded_left = left + (0,) * (size - len(left))
    padded_right = right + (0,) * (size - len(right))
    return (padded_left > padded_right) - (padded_left < padded_right)


def _prefix(game, value):
    game_nums = _nums(game)
    prefix = _nums(value)
    if not prefix:
        return True
    return game_nums[:len(prefix)] == prefix


def _bracket(game, expr):
    """``[1.20,1.21)``, ``[1.20.1]``, ``(1.20.1,)`` and friends."""
    low_inclusive = expr[0] == "["
    high_inclusive = expr[-1] == "]"
    parts = [part.strip() for part in expr[1:-1].split(",")]
    game_nums = _nums(game)
    if len(parts) == 1:
        equal = _cmp(game_nums, _nums(parts[0])) == 0
        return equal if low_inclusive else not equal
    low = parts[0] if parts else ""
    high = parts[1] if len(parts) > 1 else ""
    if low:
        order = _cmp(game_nums, _nums(low))
        if order < 0 or (order == 0 and not low_inclusive):
            return False
    if high:
        order = _cmp(game_nums, _nums(high))
        if order > 0 or (order == 0 and not high_inclusive):
            return False
    return True


def _caret_upper(value):
    nums = list(_nums(value))
    position = next((index for index, part in enumerate(nums) if part), 0)
    upper = nums[:position] + [nums[position] + 1]
    return tuple(upper)


def _token(game, token):
    token = token.strip()
    if not token or token in ("*", "x", "X"):
        return True
    if token[0] in "[(" and token[-1] in ")]":
        return _bracket(game, token)
    operator = ""
    for candidate in _OPERATORS:
        if token.startswith(candidate):
            operator = candidate
            token = token[len(candidate):].strip()
            break
    if token.endswith(".x") or token.endswith(".X") or token.endswith(".*"):
        return _prefix(game, token[:-2])
    game_nums = _nums(game)
    value_nums = _nums(token)
    if not value_nums:
        return True
    if not operator:
        # A bare version means "this release or its patches" — a mod marked
        # 1.20 is fine on 1.20.4, and that is also how players read it.
        return _prefix(game, token)
    order = _cmp(game_nums, value_nums)
    if operator == ">=":
        return order >= 0
    if operator == ">":
        return order > 0
    if operator == "<=":
        return order <= 0
    if operator == "<":
        return order < 0
    if operator == "!=":
        return order != 0
    if operator == "=":
        return order == 0
    if operator == "^":
        if order < 0:
            return False
        return _cmp(game_nums, _caret_upper(token)) < 0
    if operator == "~":
        if order < 0:
            return False
        prefix = value_nums[:-1] + (value_nums[-1] + 1,) \
            if len(value_nums) > 1 else (value_nums[0] + 1,)
        return _cmp(game_nums, prefix) < 0
    return True


def matches_range(game, expr):
    """True when ``game`` satisfies one dependency range expression."""
    expr = str(expr or "").strip()
    if not expr:
        return True
    if expr[0] in "[(" and expr[-1] in ")]":
        return _bracket(game, expr)
    tokens = re.findall(r"[\[(][^\])]*[\])]|[^\s]+", expr)
    if len(tokens) > 1:
        return all(_token(game, token) for token in tokens)
    if not tokens:
        return True
    if "," in tokens[0]:
        return any(_token(game, part) for part in tokens[0].split(","))
    return _token(game, tokens[0])


def matches_any(game, ranges):
    """True when no range is declared, or at least one of them matches."""
    wanted = [str(item).strip() for item in (ranges or []) if str(item).strip()]
    if not wanted:
        return True
    return any(matches_range(game, item) for item in wanted)
