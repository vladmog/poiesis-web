"""The fallback for pages the deterministic parser cannot read.

The division of labour here is deliberate. The model is **not** asked to emit
events with column numbers: counting characters is exactly what a language model
is worst at and what `parse.py` is exactly right at. It is asked instead to do
the thing it is genuinely good at - look at a page of advertising, comments,
prose and broken wrapping, and hand back the tab that was buried in it, with its
lines realigned and its rows squared up.

That cleaned ASCII then goes through the same parser and the same `validate()` as
a well-formed page would. So the model normalises layout and never invents notes:
if it hallucinated a fret, the parser still has to find it in a column, and the
validator still has to accept it.
"""
from __future__ import annotations

import json
import os
import pathlib
from typing import List, Tuple

# The .env lives at the repo root, one level above this version's directory.
ENV_PATH = pathlib.Path(__file__).resolve().parent.parent.parent / ".env"

MODEL = "claude-opus-5"

# Tabs get long, and long non-streaming requests hit HTTP timeouts.
MAX_TOKENS = 32000

SYSTEM = """\
You recover guitar and bass tablature from the text of a web page.

The input is a scraped page: it holds navigation, comments, chord charts, prose \
and possibly lyrics around the tab itself. Return only the tablature.

Rules:
- Reproduce the fret numbers exactly as they appear. Never invent, transpose, \
complete or "improve" a passage. If a section is unreadable, omit it.
- Each block is a set of lines read together, one per string, ordered as \
printed: the highest-pitched string first.
- Every line in a block must be the same length, and a given character column \
must mean the same instant on every line of that block. Repair ragged alignment \
caused by wrapping; do not re-space music that is already aligned.
- Keep the string-name prefix (`e|`, `B|`, `G|`, `D|`, `A|`, `E|`) on every line. \
For bass, use the four lines `G|`, `D|`, `A|`, `E|`.
- Preserve technique characters where they appear: h p b r / \\ ~ x t s.
- Do not include lyrics, prose, tutorials, comments or chord-shape diagrams.
- `label` is a section name like "Intro" or "Chorus" if the page gives one.
"""

SCHEMA = {
    "type": "object",
    "properties": {
        "title": {"type": "string"},
        "artist": {"type": "string"},
        "tuning": {
            "type": "array",
            "items": {"type": "string"},
            "description": ("Pitches, highest string first, e.g. "
                            "['E4','B3','G3','D3','A2','E2']. Empty if not stated."),
        },
        "capo": {"type": "integer"},
        "blocks": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "label": {"type": "string"},
                    "lines": {"type": "array", "items": {"type": "string"}},
                },
                "required": ["label", "lines"],
                "additionalProperties": False,
            },
        },
    },
    "required": ["title", "artist", "tuning", "capo", "blocks"],
    "additionalProperties": False,
}


class LLMUnavailable(RuntimeError):
    """No key, no package, or the call failed. The caller falls back."""


def _api_key() -> str:
    key = os.environ.get("ANTHROPIC_API_KEY")
    if key:
        return key
    # Read the root .env directly rather than depending on python-dotenv, so the
    # fallback works whether or not that optional package is installed.
    try:
        for line in ENV_PATH.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if line.startswith("ANTHROPIC_API_KEY="):
                return line.split("=", 1)[1].strip().strip("'\"")
    except OSError:
        pass
    raise LLMUnavailable(
        f"ANTHROPIC_API_KEY is not set and was not found in {ENV_PATH}")


def available() -> bool:
    """Whether the fallback could run, without running it."""
    try:
        _api_key()
    except LLMUnavailable:
        return False
    try:
        import anthropic                                          # noqa: F401
    except ImportError:
        return False
    return True


def to_ascii(payload: dict) -> str:
    """Rebuild plain tab text from the model's reply, for the parser to read."""
    out: List[str] = []
    for block in payload.get("blocks") or []:
        label = (block.get("label") or "").strip()
        if label:
            out.append(f"[{label}]")
        for line in block.get("lines") or []:
            out.append(str(line).rstrip())
        out.append("")
    return "\n".join(out)


def transcribe(text: str, hint_title: str = "") -> Tuple[str, dict]:
    """Ask the model for the tab hidden in `text`.

    Returns the cleaned ASCII and the raw payload. Raises `LLMUnavailable` when
    the call cannot be made at all, so the caller can fall back rather than fail.
    """
    key = _api_key()
    try:
        import anthropic
    except ImportError:
        raise LLMUnavailable(
            "the anthropic package is not installed; "
            "run pip install -r requirements.txt") from None

    client = anthropic.Anthropic(api_key=key)
    prompt = f"Page title: {hint_title}\n\n{text}" if hint_title else text

    try:
        with client.messages.stream(
            model=MODEL,
            max_tokens=MAX_TOKENS,
            system=SYSTEM,
            output_config={"format": {"type": "json_schema", "schema": SCHEMA}},
            messages=[{"role": "user", "content": prompt}],
        ) as stream:
            response = stream.get_final_message()
    except Exception as exc:                                      # noqa: BLE001
        raise LLMUnavailable(f"the model call failed: {exc}") from None

    if response.stop_reason == "refusal":
        raise LLMUnavailable("the model declined to transcribe this page")

    try:
        body = next(b.text for b in response.content if b.type == "text")
        payload = json.loads(body)
    except (StopIteration, ValueError) as exc:
        raise LLMUnavailable(f"the reply was not usable JSON: {exc}") from None
    return to_ascii(payload), payload
