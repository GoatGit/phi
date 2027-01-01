#!/usr/bin/env python3
"""RSI R3 adversarial cut: WCAG AA contrast, scroll-margin, iOS bg-fixed, a11y JS, CSP & SEO files."""

from pathlib import Path
import re
import unittest

ROOT = Path(__file__).resolve().parents[1]
WEB = ROOT / "website"


def _lum(hex_color: str) -> float:
    h = hex_color.lstrip("#")
    vals = []
    for i in (0, 2, 4):
        c = int(h[i : i + 2], 16) / 255.0
        vals.append(c / 12.92 if c <= 0.03928 else ((c + 0.055) / 1.055) ** 2.4)
    return 0.2126 * vals[0] + 0.7152 * vals[1] + 0.0722 * vals[2]


def contrast(c1: str, c2: str) -> float:
    l1, l2 = sorted((_lum(c1), _lum(c2)), reverse=True)
    return (l1 + 0.05) / (l2 + 0.05)


class WebsiteR3CutTests(unittest.TestCase):
    def test_wcag_aa_contrast_muted_soft_and_btn_primary(self):
        css = (WEB / "css" / "style.css").read_text(encoding="utf-8")
        # Light theme --muted-soft on --paper-2 (#ede9e2)
        light_block = css.split('[data-theme="dark"]')[0]
        dark_block = css.split('[data-theme="dark"]')[1].split("}")[0]
        m_light = re.search(r"--muted-soft:\s*(#[0-9a-fA-F]{6})", light_block)
        m_dark = re.search(r"--muted-soft:\s*(#[0-9a-fA-F]{6})", dark_block)
        self.assertIsNotNone(m_light)
        self.assertIsNotNone(m_dark)
        self.assertGreaterEqual(contrast(m_light.group(1), "#ede9e2"), 4.5)
        self.assertGreaterEqual(contrast(m_dark.group(1), "#1c1a17"), 4.5)
        # .btn-primary background vs #ffffff
        btn = re.search(r"\.btn-primary\s*\{[^}]*background:\s*([^;]+);", css)
        self.assertIsNotNone(btn)
        bg = btn.group(1).strip()
        if bg == "var(--accent)":
            bg = "#f97316"
        self.assertTrue(bg.startswith("#"), f"Unexpected .btn-primary bg: {bg}")
        self.assertGreaterEqual(contrast(bg, "#ffffff"), 4.5)

    def test_no_background_attachment_fixed_and_complete_scroll_margin(self):
        css = (WEB / "css" / "style.css").read_text(encoding="utf-8")
        self.assertNotIn("background-attachment: fixed", css)
        for anchor in ("#apps", "#faq", "#download", "#feat-autogov", "#connectors"):
            self.assertIn(anchor, css)

    def test_main_js_reduced_motion_aria_pressed_and_tab_keyboard(self):
        js = (WEB / "js" / "main.js").read_text(encoding="utf-8")
        self.assertIn("aria-pressed", js)
        self.assertIn("prefers-reduced-motion", js)
        self.assertIn("ArrowRight", js)
        self.assertIn("ArrowLeft", js)

    def test_headers_include_csp_and_seo_files_exist(self):
        headers = (WEB / "_headers").read_text(encoding="utf-8")
        self.assertIn("Content-Security-Policy:", headers)
        self.assertIn("frame-ancestors 'none'", headers)
        self.assertTrue((WEB / "robots.txt").exists())
        self.assertTrue((WEB / "sitemap.xml").exists())
        sitemap = (WEB / "sitemap.xml").read_text(encoding="utf-8")
        self.assertIn("https://usephi.dev/en/", sitemap)
        self.assertIn("https://usephi.dev/ja/", sitemap)
        self.assertIn("https://usephi.dev/privacy/", sitemap)


if __name__ == "__main__":
    unittest.main()
