"""Panels protocol v1 types, validation and declarative manifest builders.

Pure Python with no third-party dependencies so it can be used by full Linux
robots as well as small services and test harnesses.
"""

from __future__ import annotations

import math
import re
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import urlparse

PANELS_API_VERSION = 1
AUTH_MODES = ("none", "key", "account")
LATENCY_MODES = ("full", "balanced", "low-bandwidth", "minimal")
ASSET_KINDS = ("bundle", "style", "icon", "static")
SETTINGS_FIELD_TYPES = ("boolean", "number", "range", "string", "select", "action")
WS_FRAME_TYPES = {
    "subscribe",
    "unsubscribe",
    "publish",
    "client.context",
    "auth",
    "event",
    "subscribed",
    "unsubscribed",
    "assets.changed",
    "settings.changed",
    "notification",
    "error",
}
ROBOT_ID_RE = re.compile(r"^[A-Za-z0-9._-]+$")
SHA256_RE = re.compile(r"^[a-f0-9]{64}$", re.IGNORECASE)
ASSET_PREFIX = "/panels/v1/assets/"


@dataclass
class ValidationResult:
    valid: bool
    errors: list[str] = field(default_factory=list)
    value: Any = None


class ProtocolValidationError(ValueError):
    def __init__(self, kind: str, errors: list[str]):
        super().__init__(f"Invalid {kind}: {'; '.join(errors)}")
        self.kind = kind
        self.errors = errors


def _is_obj(value: Any) -> bool:
    return isinstance(value, dict)


def _is_str(value: Any) -> bool:
    return isinstance(value, str) and len(value) > 0


def _is_num(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def _is_int(value: Any) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _is_bool(value: Any) -> bool:
    return isinstance(value, bool)


def _robot_id(value: Any) -> bool:
    return (
        isinstance(value, str)
        and 0 < len(value) <= 128
        and value not in (".", "..")
        and ".." not in value
        and ROBOT_ID_RE.match(value) is not None
    )


def _asset_path(value: Any) -> bool:
    return (
        isinstance(value, str)
        and value.startswith(ASSET_PREFIX)
        and len(value) > len(ASSET_PREFIX)
        and ".." not in value
        and "//" not in value
        and "\\" not in value
    )


def validate_info(data: Any) -> ValidationResult:
    errors: list[str] = []
    if not _is_obj(data):
        return ValidationResult(False, ["info must be an object"])
    if not _robot_id(data.get("id")):
        errors.append("id must be a non-empty robot id using letters, digits, '.', '_' or '-'")
    if not _is_str(data.get("name")):
        errors.append("name must be a non-empty string")
    if not _is_str(data.get("edition")) or not data["edition"].strip():
        errors.append("edition must be a non-empty string")
    if "icon" in data and not isinstance(data.get("icon"), str):
        errors.append("icon must be a string")
    if "description" in data and not isinstance(data.get("description"), str):
        errors.append("description must be a string")
    if not _is_str(data.get("transport")):
        errors.append("transport must be a non-empty string")
    if not _is_int(data.get("protocolVersion")) or data.get("protocolVersion", 0) < 1:
        errors.append("protocolVersion must be a positive integer")
    if not _is_str(data.get("assetsVersion")):
        errors.append("assetsVersion must be a non-empty string")
    auth = data.get("auth")
    if not _is_obj(auth):
        errors.append("auth must be an object")
    elif auth.get("mode") not in AUTH_MODES:
        errors.append("auth.mode must be none, key or account")
    caps = data.get("capabilities")
    if not _is_obj(caps):
        errors.append("capabilities must be an object")
    else:
        for key in ("ws", "batch", "settings", "declarativeOnly"):
            if not _is_bool(caps.get(key)):
                errors.append(f"capabilities.{key} must be a boolean")
    limits = data.get("limits")
    if not _is_obj(limits):
        errors.append("limits must be an object")
    else:
        if not _is_num(limits.get("maxConcurrentRequests")) or limits.get("maxConcurrentRequests", 0) <= 0:
            errors.append("limits.maxConcurrentRequests must be > 0")
        if not _is_num(limits.get("maxTelemetryHz")) or limits.get("maxTelemetryHz", 0) <= 0:
            errors.append("limits.maxTelemetryHz must be > 0")
    return ValidationResult(not errors, errors, None if errors else data)


def assert_valid_info(data: Any) -> dict:
    result = validate_info(data)
    if not result.valid:
        raise ProtocolValidationError("info", result.errors)
    return result.value


def validate_asset_entry(data: Any, path: str = "assets[]") -> ValidationResult:
    errors: list[str] = []
    if not _is_obj(data):
        return ValidationResult(False, [f"{path} must be an object"])
    if not _asset_path(data.get("path")):
        errors.append(f"{path}.path must be a /panels/v1/assets/... path without traversal")
    if "sha256" in data and SHA256_RE.match(str(data.get("sha256"))) is None:
        errors.append(f"{path}.sha256 must be a 64-character hex digest")
    if "etag" in data and not isinstance(data.get("etag"), str):
        errors.append(f"{path}.etag must be a string")
    if data.get("kind") not in ASSET_KINDS:
        errors.append(f"{path}.kind must be bundle, style, icon or static")
    if "size" in data and not _is_num(data.get("size")):
        errors.append(f"{path}.size must be a number")
    return ValidationResult(not errors, errors, None if errors else data)


def _is_json_value(value: Any, depth: int = 0) -> bool:
    if value is None or isinstance(value, (str, bool)):
        return True
    if isinstance(value, (int, float)):
        return math.isfinite(value)
    if depth >= 6:
        return False
    if isinstance(value, list):
        return all(_is_json_value(v, depth + 1) for v in value)
    if isinstance(value, dict):
        return all(_is_json_value(v, depth + 1) for v in value.values())
    return False


def validate_declarative_config(data: Any) -> ValidationResult:
    errors: list[str] = []
    if not _is_obj(data):
        return ValidationResult(False, ["declarative config must be an object"])
    for key, value in data.items():
        if not _is_json_value(value):
            errors.append(f"config.{key} has an unsupported value type")
    return ValidationResult(not errors, errors, None if errors else data)


def _validate_component(data: Any, path: str, is_widget: bool) -> list[str]:
    errors: list[str] = []
    if not _is_obj(data):
        return [f"{path} must be an object"]
    if not _is_str(data.get("id")):
        errors.append(f"{path}.id must be a non-empty string")
    if not _is_str(data.get("name")):
        errors.append(f"{path}.name must be a non-empty string")
    has_custom = _is_str(data.get("entry")) or _is_str(data.get("mountName"))
    has_builtin = _is_str(data.get("builtin"))
    if not has_custom and not has_builtin:
        errors.append(f"{path} must declare either entry/mountName or builtin")
    if _is_str(data.get("entry")) and not _asset_path(data.get("entry")):
        errors.append(f"{path}.entry must point under {ASSET_PREFIX} without traversal")
    if _is_str(data.get("mountName")) and not _is_str(data.get("entry")):
        errors.append(f"{path}.mountName requires entry")
    if "config" in data:
        cfg = validate_declarative_config(data["config"])
        errors.extend(f"{path}.{e}" for e in cfg.errors)
    if is_widget:
        for dim in ("minW", "minH", "maxW", "maxH"):
            if dim in data and (not _is_int(data[dim]) or data[dim] < 1):
                errors.append(f"{path}.{dim} must be a positive integer")
    if "topics" in data:
        topics = data.get("topics")
        if not isinstance(topics, list) or any(not isinstance(t, str) for t in topics):
            errors.append(f"{path}.topics must be an array of strings")
    return errors


def validate_widget_manifest(data: Any, idx: int = 0) -> ValidationResult:
    errors = _validate_component(data, f"widgets[{idx}]", True)
    return ValidationResult(not errors, errors, None if errors else data)


def validate_navlet_manifest(data: Any, idx: int = 0) -> ValidationResult:
    errors = _validate_component(data, f"navlets[{idx}]", False)
    return ValidationResult(not errors, errors, None if errors else data)


def validate_template(data: Any, idx: int = 0) -> ValidationResult:
    errors: list[str] = []
    path = f"templates[{idx}]"
    if not _is_obj(data):
        return ValidationResult(False, [f"{path} must be an object"])
    if not _is_str(data.get("name")):
        errors.append(f"{path}.name must be a non-empty string")
    widgets = data.get("widgets")
    if not isinstance(widgets, list):
        errors.append(f"{path}.widgets must be an array")
    else:
        for gi, group in enumerate(widgets):
            if not _is_obj(group):
                errors.append(f"{path}.widgets[{gi}] must be an object")
                continue
            for key in ("x", "y", "w", "h"):
                if not _is_int(group.get(key)) or group.get(key, -1) < 0:
                    errors.append(f"{path}.widgets[{gi}].{key} must be a non-negative integer")
            if group.get("w", 0) < 1 or group.get("h", 0) < 1:
                errors.append(f"{path}.widgets[{gi}] size must be >= 1")
            entries = group.get("widgets")
            if not isinstance(entries, list):
                errors.append(f"{path}.widgets[{gi}].widgets must be an array")
            elif any(not _is_obj(w) or not isinstance(w.get("widgetID"), str) for w in entries):
                errors.append(f"{path}.widgets[{gi}].widgets entries need widgetID")
    navlets = data.get("navlets")
    if not isinstance(navlets, list):
        errors.append(f"{path}.navlets must be an array")
    elif any(not _is_obj(n) or not isinstance(n.get("navletID"), str) for n in navlets):
        errors.append(f"{path}.navlets entries need navletID")
    return ValidationResult(not errors, errors, None if errors else data)


def validate_settings_field(data: Any, path: str = "field") -> ValidationResult:
    errors: list[str] = []
    if not _is_obj(data):
        return ValidationResult(False, [f"{path} must be an object"])
    if not _is_str(data.get("key")):
        errors.append(f"{path}.key must be a non-empty string")
    if not _is_str(data.get("label")):
        errors.append(f"{path}.label must be a non-empty string")
    if data.get("type") not in SETTINGS_FIELD_TYPES:
        errors.append(f"{path}.type must be one of {', '.join(SETTINGS_FIELD_TYPES)}")
    if data.get("type") == "range":
        if (
            not _is_num(data.get("min"))
            or not _is_num(data.get("max"))
            or data.get("min") >= data.get("max")
        ):
            errors.append(f"{path} range requires min < max")
    if data.get("type") == "select":
        options = data.get("options")
        if not isinstance(options, list) or not options:
            errors.append(f"{path} select requires non-empty options")
        elif any(
            not _is_obj(o) or not isinstance(o.get("label"), str) or "value" not in o
            for o in options
        ):
            errors.append(f"{path}.options need label and value")
    if data.get("type") == "action" and "default" in data:
        errors.append(f"{path} action fields cannot have a default")
    return ValidationResult(not errors, errors, None if errors else data)


def validate_settings_schema(data: Any) -> ValidationResult:
    errors: list[str] = []
    if not _is_obj(data):
        return ValidationResult(False, ["settingsSchema must be an object"])
    sections = data.get("sections")
    if not isinstance(sections, list):
        return ValidationResult(False, ["settingsSchema.sections must be an array"])
    seen: set[str] = set()
    for si, section in enumerate(sections):
        if not _is_obj(section):
            errors.append(f"sections[{si}] must be an object")
            continue
        if not _is_str(section.get("id")):
            errors.append(f"sections[{si}].id must be a non-empty string")
        if not _is_str(section.get("title")):
            errors.append(f"sections[{si}].title must be a non-empty string")
        fields = section.get("fields")
        if not isinstance(fields, list):
            errors.append(f"sections[{si}].fields must be an array")
            continue
        for fi, field_data in enumerate(fields):
            res = validate_settings_field(field_data, f"sections[{si}].fields[{fi}]")
            errors.extend(res.errors)
            if _is_obj(field_data) and _is_str(field_data.get("key")):
                key = field_data["key"]
                if key in seen:
                    errors.append(f"duplicate settings key: {key}")
                seen.add(key)
    return ValidationResult(not errors, errors, None if errors else data)


def validate_batch_request(data: Any) -> ValidationResult:
    errors: list[str] = []
    if not _is_obj(data):
        return ValidationResult(False, ["batch request must be an object"])
    path = data.get("path")
    if not _is_str(path) or not path.startswith("/"):
        errors.append("batch request path must start with /")
    if "method" in data and data.get("method") not in ("GET", "POST", "PATCH", "PUT", "DELETE"):
        errors.append("batch request method is not supported")
    return ValidationResult(not errors, errors, None if errors else data)


def validate_batch_response(data: Any) -> ValidationResult:
    errors: list[str] = []
    if not _is_obj(data):
        return ValidationResult(False, ["batch response must be an object"])
    status = data.get("status")
    if not _is_int(status) or not (100 <= status <= 599):
        errors.append("batch response status must be a valid HTTP status")
    if "error" in data and not isinstance(data.get("error"), str):
        errors.append("batch response error must be a string")
    return ValidationResult(not errors, errors, None if errors else data)


def validate_ws_frame(data: Any) -> ValidationResult:
    errors: list[str] = []
    if not _is_obj(data):
        return ValidationResult(False, ["frame must be an object"])
    ftype = data.get("type")
    if not _is_str(ftype):
        return ValidationResult(False, ["frame.type must be a non-empty string"])
    if ftype in ("subscribe", "unsubscribe"):
        if not _is_str(data.get("topic")):
            errors.append(f"{ftype} requires topic")
    elif ftype == "publish":
        if not _is_str(data.get("topic")):
            errors.append("publish requires topic")
    elif ftype == "client.context":
        ctx = data.get("context")
        if ctx is None:
            errors.append("client.context requires context")
        elif not _is_obj(ctx):
            errors.append("client.context.context must be an object")
        else:
            if ctx.get("latencyMode") not in LATENCY_MODES:
                errors.append("client.context.latencyMode is invalid")
            if not isinstance(ctx.get("visibleWidgets"), list) or any(
                not isinstance(v, str) for v in ctx["visibleWidgets"]
            ):
                errors.append("client.context.visibleWidgets must be an array of strings")
            if not isinstance(ctx.get("activeTopics"), list) or any(
                not isinstance(v, str) for v in ctx["activeTopics"]
            ):
                errors.append("client.context.activeTopics must be an array of strings")
    elif ftype == "event":
        if not _is_str(data.get("topic")):
            errors.append("event requires topic")
    elif ftype in ("subscribed", "unsubscribed"):
        if not _is_str(data.get("topic")):
            errors.append(f"{ftype} requires topic")
    elif ftype == "assets.changed":
        if not _is_str(data.get("assetsVersion")):
            errors.append("assets.changed requires assetsVersion")
    elif ftype == "settings.changed":
        if not _is_obj(data.get("settings")):
            errors.append("settings.changed requires settings object")
    elif ftype == "notification":
        if not _is_str(data.get("message")):
            errors.append("notification requires message")
        if "level" in data and data.get("level") not in ("info", "warning", "error"):
            errors.append("notification level is invalid")
    elif ftype == "error":
        if not _is_str(data.get("message")):
            errors.append("error requires message")
    elif ftype == "auth":
        pass
    else:
        errors.append(f"unknown frame type: {ftype}")
    return ValidationResult(not errors, errors, None if errors else data)


def validate_manifest(data: Any) -> ValidationResult:
    errors: list[str] = []
    if not _is_obj(data):
        return ValidationResult(False, ["manifest must be an object"])
    if not _is_str(data.get("assetsVersion")):
        errors.append("assetsVersion must be a non-empty string")
    if "assetsBaseUrl" in data:
        url = data.get("assetsBaseUrl")
        if not _is_str(url):
            errors.append("assetsBaseUrl must be a string")
        else:
            parsed = urlparse(url)
            if parsed.scheme not in ("http", "https") or not parsed.netloc:
                errors.append("assetsBaseUrl must be a valid http(s) URL")

    asset_paths: set[str] = set()
    assets = data.get("assets")
    if not isinstance(assets, list):
        errors.append("assets must be an array")
    else:
        for i, asset in enumerate(assets):
            res = validate_asset_entry(asset, f"assets[{i}]")
            errors.extend(res.errors)
            if _is_obj(asset) and _is_str(asset.get("path")):
                if asset["path"] in asset_paths:
                    errors.append(f"duplicate asset path: {asset['path']}")
                asset_paths.add(asset["path"])

    widgets = data.get("widgets")
    if not isinstance(widgets, list):
        errors.append("widgets must be an array")
    else:
        ids: set[str] = set()
        for i, widget in enumerate(widgets):
            errors.extend(validate_widget_manifest(widget, i).errors)
            if _is_obj(widget) and _is_str(widget.get("id")):
                if widget["id"] in ids:
                    errors.append(f"duplicate widget id: {widget['id']}")
                ids.add(widget["id"])
                if _is_str(widget.get("entry")) and widget["entry"] not in asset_paths:
                    errors.append(f"widgets[{i}].entry is not listed in assets[]: {widget['entry']}")

    navlets = data.get("navlets")
    if not isinstance(navlets, list):
        errors.append("navlets must be an array")
    else:
        ids = set()
        for i, navlet in enumerate(navlets):
            errors.extend(validate_navlet_manifest(navlet, i).errors)
            if _is_obj(navlet) and _is_str(navlet.get("id")):
                if navlet["id"] in ids:
                    errors.append(f"duplicate navlet id: {navlet['id']}")
                ids.add(navlet["id"])
                if _is_str(navlet.get("entry")) and navlet["entry"] not in asset_paths:
                    errors.append(f"navlets[{i}].entry is not listed in assets[]: {navlet['entry']}")

    templates = data.get("templates")
    if not isinstance(templates, list):
        errors.append("templates must be an array")
    else:
        for i, template in enumerate(templates):
            errors.extend(validate_template(template, i).errors)

    if "settingsSchema" in data:
        errors.extend(validate_settings_schema(data["settingsSchema"]).errors)
    return ValidationResult(not errors, errors, None if errors else data)


def assert_valid_manifest(data: Any) -> dict:
    result = validate_manifest(data)
    if not result.valid:
        raise ProtocolValidationError("manifest", result.errors)
    return result.value


def assert_valid_ws_frame(data: Any) -> dict:
    result = validate_ws_frame(data)
    if not result.valid:
        raise ProtocolValidationError("ws frame", result.errors)
    return result.value


def is_compatible_protocol(info: dict) -> bool:
    return info.get("protocolVersion") == PANELS_API_VERSION


# ---------------------------------------------------------------------------
# Builders
# ---------------------------------------------------------------------------


def make_info(
    robot_id: str,
    name: str,
    *,
    edition: str,
    assets_version: str = "v1",
    auth_mode: str = "none",
    ws: bool = True,
    batch: bool = True,
    settings: bool = True,
    declarative_only: bool = False,
    max_concurrent_requests: int = 6,
    max_telemetry_hz: float = 60,
    icon: str | None = None,
    description: str | None = None,
    transport: str = "http",
    protocol_version: int = PANELS_API_VERSION,
    realm: str | None = None,
    extra_capabilities: dict | None = None,
) -> dict:
    info: dict[str, Any] = {"id": robot_id, "name": name}
    if icon is not None:
        info["icon"] = icon
    if description is not None:
        info["description"] = description
    info.update(
        {
            "transport": transport,
            "protocolVersion": protocol_version,
            "assetsVersion": assets_version,
            "edition": edition,
            "auth": {"mode": auth_mode, **({"realm": realm} if realm else {})},
            "capabilities": {
                "ws": ws,
                "batch": batch,
                "settings": settings,
                "declarativeOnly": declarative_only,
                **(extra_capabilities or {}),
            },
            "limits": {
                "maxConcurrentRequests": max_concurrent_requests,
                "maxTelemetryHz": max_telemetry_hz,
            },
        }
    )
    return info


def build_beacon(
    info: dict,
    port: int,
    *,
    host: str | None = None,
    ttl_ms: int = 2500,
    path: str | None = None,
) -> dict:
    beacon: dict[str, Any] = {
        "t": "panels.beacon",
        "id": info["id"],
        "name": info["name"],
        "port": port,
    }
    if host:
        beacon["host"] = host
    if path:
        beacon["path"] = path
    beacon.update(
        {
            "transport": info.get("transport", "http"),
            "protocolVersion": info.get("protocolVersion", PANELS_API_VERSION),
            "assetsVersion": info.get("assetsVersion", ""),
            "edition": info.get("edition", ""),
            "auth": {"mode": info.get("auth", {}).get("mode", "none")},
        }
    )
    if info.get("icon"):
        beacon["icon"] = info["icon"]
    if info.get("description"):
        beacon["description"] = info["description"]
    beacon["capabilities"] = dict(info.get("capabilities", {}))
    beacon["limits"] = dict(info.get("limits", {}))
    beacon["ttlMs"] = ttl_ms
    return beacon


def declarative_widget(
    widget_id: str,
    name: str,
    builtin: str,
    config: dict | None = None,
    *,
    min_w: int | None = None,
    min_h: int | None = None,
    max_w: int | None = None,
    max_h: int | None = None,
    topics: list[str] | None = None,
) -> dict:
    widget: dict[str, Any] = {"id": widget_id, "name": name, "builtin": builtin}
    if config is not None:
        widget["config"] = config
    for key, value in (("minW", min_w), ("minH", min_h), ("maxW", max_w), ("maxH", max_h)):
        if value is not None:
            widget[key] = value
    if topics is not None:
        widget["topics"] = topics
    return widget


def declarative_navlet(
    navlet_id: str,
    name: str,
    builtin: str,
    config: dict | None = None,
    *,
    topics: list[str] | None = None,
) -> dict:
    navlet: dict[str, Any] = {"id": navlet_id, "name": name, "builtin": builtin}
    if config is not None:
        navlet["config"] = config
    if topics is not None:
        navlet["topics"] = topics
    return navlet


def widget_group(x: int, y: int, w: int, h: int, *widget_ids: str) -> dict:
    return {"x": x, "y": y, "w": w, "h": h, "widgets": [{"widgetID": wid} for wid in widget_ids]}


def template(name: str, widgets: list[dict], navlets: list[str] | None = None) -> dict:
    return {
        "name": name,
        "widgets": widgets,
        "navlets": [{"navletID": nid} for nid in (navlets or [])],
    }


def settings_field(key: str, label: str, field_type: str, **extra: Any) -> dict:
    field_data: dict[str, Any] = {"key": key, "label": label, "type": field_type}
    for k, v in extra.items():
        if v is not None:
            field_data[k] = v
    return field_data


def settings_section(section_id: str, title: str, fields: list[dict], description: str | None = None) -> dict:
    section: dict[str, Any] = {"id": section_id, "title": title}
    if description is not None:
        section["description"] = description
    section["fields"] = fields
    return section


def settings_schema(sections: list[dict]) -> dict:
    return {"sections": sections}


def make_manifest(
    assets_version: str,
    *,
    assets: list[dict] | None = None,
    widgets: list[dict] | None = None,
    navlets: list[dict] | None = None,
    templates: list[dict] | None = None,
    settings_schema: dict | None = None,
    assets_base_url: str | None = None,
) -> dict:
    manifest: dict[str, Any] = {"assetsVersion": assets_version}
    if assets_base_url is not None:
        manifest["assetsBaseUrl"] = assets_base_url
    manifest.update(
        {
            "assets": assets or [],
            "widgets": widgets or [],
            "navlets": navlets or [],
            "templates": templates or [],
        }
    )
    if settings_schema is not None:
        manifest["settingsSchema"] = settings_schema
    return manifest


def asset(path: str, kind: str, *, sha256: str | None = None, etag: str | None = None, size: int | None = None) -> dict:
    entry: dict[str, Any] = {"path": path if path.startswith(ASSET_PREFIX) else ASSET_PREFIX + path.lstrip("/"), "kind": kind}
    if sha256 is not None:
        entry["sha256"] = sha256
    if etag is not None:
        entry["etag"] = etag
    if size is not None:
        entry["size"] = size
    return entry
