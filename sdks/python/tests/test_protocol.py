import json
import unittest
from pathlib import Path

from panels_sdk.protocol import (
    PANELS_API_VERSION,
    asset,
    assert_valid_info,
    assert_valid_manifest,
    assert_valid_ws_frame,
    build_beacon,
    declarative_navlet,
    declarative_widget,
    is_compatible_protocol,
    make_info,
    make_manifest,
    settings_field,
    settings_schema,
    settings_section,
    template,
    validate_declarative_config,
    validate_info,
    validate_manifest,
    validate_settings_schema,
    validate_ws_frame,
    widget_group,
)

FIXTURES = json.loads(
    (Path(__file__).resolve().parents[3] / "protocol" / "fixtures.json").read_text()
)


class ProtocolFixtureTests(unittest.TestCase):
    def test_golden_info_validates_and_builder_matches(self):
        self.assertEqual(validate_info(FIXTURES["info"]).errors, [])
        self.assertEqual(assert_valid_info(FIXTURES["info"])["id"], "fixture-robot")
        info = make_info(
            "fixture-robot",
            "Fixture Robot",
            edition="Fixture Edition",
            assets_version="fixture-1",
            icon="/panels/v1/assets/icon.svg",
            description="Shared conformance robot",
            ws=True,
            batch=True,
            settings=True,
            declarative_only=True,
            max_concurrent_requests=4,
            max_telemetry_hz=10,
        )
        self.assertEqual(info, FIXTURES["info"])
        self.assertTrue(is_compatible_protocol(info))
        self.assertEqual(PANELS_API_VERSION, 1)

    def test_golden_manifest_builders_match(self):
        manifest = make_manifest(
            "fixture-1",
            assets=[asset("/panels/v1/assets/icon.svg", "icon", etag='"icon-1"')],
            widgets=[
                declarative_widget(
                    "telemetry",
                    "Telemetry",
                    "telemetry",
                    {
                        "title": "Telemetry",
                        "topic": "telemetry",
                        "metrics": [
                            {"key": "battery", "label": "Battery", "unit": "%"},
                            {"key": "speed", "label": "Speed", "unit": "m/s"},
                        ],
                    },
                    min_w=3,
                    min_h=2,
                    topics=["telemetry"],
                ),
                declarative_widget(
                    "controls",
                    "Controls",
                    "controls",
                    {
                        "title": "Controls",
                        "actions": [
                            {"label": "Beep", "topic": "command", "payload": {"beep": True}}
                        ],
                    },
                    min_w=3,
                    min_h=2,
                    topics=["command"],
                ),
            ],
            navlets=[
                declarative_navlet("workspaces", "Workspaces", "workspaces"),
                declarative_navlet(
                    "badge",
                    "Battery Badge",
                    "badge",
                    {"label": "Battery", "topic": "telemetry", "field": "battery", "unit": "%"},
                    topics=["telemetry"],
                ),
            ],
            templates=[
                template(
                    "Fixture Dashboard",
                    [
                        widget_group(0, 0, 4, 3, "telemetry"),
                        widget_group(4, 0, 4, 3, "controls"),
                    ],
                    ["workspaces", "badge"],
                )
            ],
            settings_schema=settings_schema(
                [
                    settings_section(
                        "node",
                        "Node",
                        [
                            settings_field("enabled", "Enabled", "boolean", default=True),
                            settings_field(
                                "rate",
                                "Rate (Hz)",
                                "range",
                                min=1,
                                max=10,
                                step=1,
                                default=2,
                            ),
                            settings_field(
                                "mode",
                                "Mode",
                                "select",
                                options=[
                                    {"label": "Low", "value": "low"},
                                    {"label": "High", "value": "high"},
                                ],
                                default="low",
                            ),
                            settings_field("name", "Name", "string", default="Fixture"),
                            settings_field("reboot", "Reboot", "action"),
                        ],
                    )
                ]
            ),
        )
        self.assertEqual(manifest, FIXTURES["manifest"])
        self.assertEqual(validate_manifest(manifest).errors, [])
        self.assertEqual(assert_valid_manifest(manifest)["widgets"][0]["id"], "telemetry")

    def test_golden_beacon_matches(self):
        beacon = build_beacon(
            FIXTURES["info"],
            FIXTURES["beacon"]["port"],
            host=FIXTURES["beacon"]["host"],
            ttl_ms=FIXTURES["beacon"]["ttlMs"],
        )
        self.assertEqual(beacon, FIXTURES["beacon"])

    def test_validates_ws_frames_and_batch_messages(self):
        for frame in FIXTURES["clientWsFrames"] + FIXTURES["serverWsFrames"]:
            self.assertTrue(validate_ws_frame(frame).valid, frame)
            self.assertEqual(assert_valid_ws_frame(frame)["type"], frame["type"])
        for frame in FIXTURES["invalidWsFrames"]:
            self.assertFalse(validate_ws_frame(frame).valid, frame)

    def test_rejects_invalid_info_manifest_and_schema(self):
        for info in FIXTURES["invalidInfo"]:
            self.assertFalse(validate_info(info).valid)
        missing_edition = {k: v for k, v in FIXTURES["info"].items() if k != "edition"}
        self.assertFalse(validate_info(missing_edition).valid)
        self.assertFalse(validate_ws_frame({"type": "subscribe"}).valid)
        self.assertFalse(validate_declarative_config({"bad": object()}).valid)
        self.assertFalse(validate_declarative_config("nope").valid)
        bad_schema = {
            "sections": [
                {
                    "id": "s",
                    "title": "S",
                    "fields": [
                        {"key": "dup", "label": "A", "type": "string"},
                        {"key": "dup", "label": "B", "type": "string"},
                        {"key": "r", "label": "R", "type": "range", "min": 10, "max": 1},
                        {"key": "sel", "label": "Sel", "type": "select", "options": []},
                        {"key": "act", "label": "Act", "type": "action", "default": "x"},
                    ],
                }
            ]
        }
        errors = " ".join(validate_settings_schema(bad_schema).errors)
        self.assertIn("duplicate settings key", errors)
        self.assertIn("range requires min < max", errors)
        self.assertIn("select requires non-empty options", errors)
        self.assertIn("action fields cannot have a default", errors)
        bad_manifest = {
            "assetsVersion": "v1",
            "assets": [
                {"path": "/panels/v1/assets/a.js", "kind": "bundle"},
                {"path": "/panels/v1/assets/a.js", "kind": "bundle"},
                {"path": "/panels/v1/assets/../secret.js", "kind": "static"},
            ],
            "widgets": [{"id": "w", "name": "W", "entry": "/panels/v1/assets/missing.js"}],
            "navlets": [],
            "templates": [],
        }
        errors = " ".join(validate_manifest(bad_manifest).errors)
        self.assertIn("duplicate asset path", errors)
        self.assertIn("without traversal", errors)
        self.assertIn("not listed in assets", errors)


if __name__ == "__main__":
    unittest.main()
