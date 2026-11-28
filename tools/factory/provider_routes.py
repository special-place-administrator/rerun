import hashlib
import json
import re

CONNECTION = re.compile(r"[A-Za-z0-9_.:-]{1,64}")
MODEL = re.compile(r"(?=.{1,100}\Z)[a-z0-9][a-z0-9.-]*(?:/[a-z0-9][a-z0-9.-]*)?")
PROVIDERS = frozenset(("rerun", "anthropic", "claude", "codex", "openai", "google", "openrouter", "opencode", "custom"))


def wire_id(value, pattern):
    return value if isinstance(value, str) and pattern.fullmatch(value) else None


def fingerprint(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True).encode()).hexdigest()


def inventory(answer, off):
    listed = answer.get("connections") if isinstance(answer, dict) else None
    if not isinstance(listed, list):
        return None
    rows, duplicates = {}, set()
    for raw in listed:
        conn = wire_id(raw.get("id"), CONNECTION) if isinstance(raw, dict) else None
        if not conn:
            return None
        if conn in rows:
            duplicates.add(conn)
        models = raw.get("models")
        provider = raw.get("provider")
        rows[conn] = {
            "id": conn, "provider": provider if isinstance(provider, str) and provider in PROVIDERS else None,
            "models": sorted({m for m in models if wire_id(m, MODEL)}) if isinstance(models, list) else [],
            "enabled": conn not in off and raw.get("enabled") is not False and raw.get("disabled") is not True,
            "connected": raw.get("connected") is True and raw.get("credentialRejected") is False and raw.get("revoked") is not True,
            "default": raw.get("isDefault") is True,
        }
    if duplicates:
        return None
    saved = answer.get("default")
    default = wire_id(saved.get("connectionId"), CONNECTION) if isinstance(saved, dict) else None
    model = wire_id(saved.get("model"), MODEL) if isinstance(saved, dict) and default else None
    if not default:
        marked = sorted(k for k, row in rows.items() if row["default"])
        default = marked[0] if len(marked) == 1 else None
        if default == "rerun" and rows[default]["provider"] == "rerun":
            model = "rerun-max"
    return rows, default, model


def working(row):
    return bool(row and row["enabled"] and row["connected"] and row["provider"])


def choose(inv, own, own_model, refused):
    rows, default, default_model = inv
    refused_models = refused.get("models", {})
    owned = rows.get(own)
    preferred = own if owned and (not own_model or own_model in owned["models"]) else None
    ordered = dict.fromkeys([preferred, default, *sorted(rows)])
    for conn in ordered:
        row = rows.get(conn)
        if not working(row) or conn in refused.get("connections", ()):
            continue
        skipped = refused_models.get(conn, ())
        models = [model for model in row["models"] if model not in skipped]
        if not models:
            continue
        asked = own_model if conn == preferred or conn != default else default_model or own_model
        return dict(row, models=models, model=asked if asked in models else models[0])
    return None
