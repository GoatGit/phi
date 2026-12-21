"""Adversarial separating cut for PHI README & official website positioning and visual unification."""

from pathlib import Path
import re
import unittest

ROOT = Path(__file__).resolve().parents[2]


class TestPhiReadmeAndWebsite(unittest.TestCase):
    def read(self, rel: str) -> str:
        return (ROOT / rel).read_text(encoding="utf-8")

    def test_readme_zh_new_positioning(self) -> None:
        text = self.read("README.md")
        for token in [
            "AI 团队协作工作台",
            "多机联网",
            "Arena",
            "Relay",
            "话题",
            "双层记忆",
            "Worktree",
            "MCP",
            "Webhook",
            "ProcessWorker",
            "PhiIcons",
        ]:
            self.assertIn(token, text, f"README.md missing key capability: {token}")

    def test_readme_en_new_positioning(self) -> None:
        text = self.read("README.en.md")
        for token in [
            "AI team collaboration workbench",
            "multi-machine",
            "Arena",
            "Relay",
            "Topics",
            "dual-layer memory",
            "worktree",
            "MCP",
            "Webhook",
            "ProcessWorker",
            "PhiIcons",
        ]:
            self.assertIn(token.lower(), text.lower(), f"README.en.md missing key capability: {token}")

    def test_website_css_matches_phi_client_liquid_glass(self) -> None:
        css = self.read("website/css/style.css")
        self.assertIn("#f97316", css.lower(), "website CSS must use PHI client orange #f97316")
        self.assertIn("backdrop-filter", css, "website CSS must use liquid-glass backdrop-filter")
        self.assertNotIn("--accent: #2e6f5c", css.lower(), "legacy green accent must be removed")
        self.assertNotIn("box-shadow: 4px 4px 0 var(--line-strong)", css, "legacy comic hard shadow must be removed")

    def test_all_three_website_locales_updated_and_assets_valid(self) -> None:
        locales = [
            ("website/index.html", ["AI 团队", "多机联网", "Arena", "Relay", "双层记忆", "连接器", "glass-2"]),
            ("website/en/index.html", ["AI team", "multi-machine", "Arena", "Relay", "memory", "Connectors", "glass-2"]),
            ("website/ja/index.html", ["AI チーム", "マルチマシン", "Arena", "Relay", "メモリ", "コネクタ", "glass-2"]),
        ]
        stale_phrases = [
            "跨工具上下文与长期记忆仍在规划中",
            "跨工具的连续会话和长期记忆仍在规划中",
            "still planned",
        ]
        for rel, required in locales:
            html = self.read(rel)
            for token in required:
                self.assertIn(token, html, f"{rel} missing required token: {token}")
            for bad in stale_phrases:
                self.assertNotIn(bad, html, f"{rel} contains stale disclaimer: {bad}")
            # Verify local img src & stylesheet href exist relative to the html file
            page_dir = (ROOT / rel).parent
            for match in re.finditer(r'(?:src|href)="([^"#?:]+)"', html):
                target = match.group(1)
                if target.startswith(("http", "mailto:", "data:", "./", "en/", "ja/", "../")):
                    if target.startswith(("http", "mailto:", "data:")):
                        continue
                resolved = (page_dir / target.split("?")[0]).resolve()
                self.assertTrue(
                    resolved.exists(),
                    f"{rel} references missing local asset: {target} ({resolved})",
                )
            self.assertIn("avatars/", html, f"{rel} should showcase real PHI bot avatars")


if __name__ == "__main__":
    unittest.main()
