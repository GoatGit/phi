#!/usr/bin/env python3
"""RSI R1 adversarial cut: changelog URL parity, privacy CSS vars/cache, dead JS."""

from pathlib import Path
import re
import unittest

ROOT = Path(__file__).resolve().parents[1]


class WebsiteR1CutTests(unittest.TestCase):
    def test_chinese_changelog_url_has_no_zh_prefix(self):
        src = (ROOT / "src" / "lib" / "whatsNew.ts").read_text(encoding="utf-8")
        # Must not blindly construct https://usephi.dev/${siteLanguage}/changelog for zh/zh-TW
        self.assertNotIn("`https://usephi.dev/${siteLanguage}/changelog`", src)
        self.assertIn("https://usephi.dev/changelog", src)

    def test_privacy_pages_use_defined_css_vars_and_fresh_cache_version(self):
        css = (ROOT / "website" / "css" / "style.css").read_text(encoding="utf-8")
        defined_vars = set(re.findall(r"(--[a-z0-9-]+)\s*:", css))
        for rel in (
            "website/privacy/index.html",
            "website/en/privacy/index.html",
            "website/ja/privacy/index.html",
        ):
            with self.subTest(page=rel):
                text = (ROOT / rel).read_text(encoding="utf-8")
                self.assertNotIn("v=glass-5", text)
                for m in re.finditer(r"var\((--[a-z0-9-]+)", text):
                    var = m.group(1)
                    self.assertIn(var, defined_vars, f"Undefined CSS var {var} in {rel}")

    def test_main_js_has_no_dead_legacy_selectors(self):
        js = (ROOT / "website" / "js" / "main.js").read_text(encoding="utf-8")
        for dead in (".m-tab-btn", "data-pane-panel", "data-arena-card", "#arena-reply"):
            self.assertNotIn(dead, js)


if __name__ == "__main__":
    unittest.main()
