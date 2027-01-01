"""Run the focused desktop, mobile, and daemon regression suite from any directory."""
from pathlib import Path
import subprocess

ROOT = Path(__file__).resolve().parents[1]
CHECKS = [
    ["node", "scripts/build-connectors-sidecar.mjs"],
    ["node", "--test", "sidecar-connectors/src/design-browser.test.mjs"],
    ["node", "--experimental-strip-types", "--test", *sorted(str(p) for p in (ROOT / "workers/net-broker/test").glob("*.test.mjs"))],
    ["pnpm", "typecheck"],
    ["pnpm", "-C", "mobile", "typecheck"],
    ["pnpm", "exec", "vitest", "run", "--maxWorkers=4",
     "tests/components/DesignPreview.test.ts", "tests/components/VisualStudio.test.tsx",
     "tests/components/CommandPaletteSearch.test.tsx", "tests/components/UsageCostAccuracy.test.ts",
     "tests/components/MobilePushSettings.test.tsx", "tests/nativePush.test.ts", "tests/components/WorkbenchDock.test.tsx",
     "tests/mobileWakeInbox.test.ts", "tests/recentWorkspaces.test.ts", "tests/components/VisualLayout.test.tsx"],
    ["python3", "-m", "unittest", "scripts.tests.test_runtime_probe", "scripts.tests.test_runtime_jobs", "scripts.tests.test_runtime_flow", "scripts.tests.test_runtime_session", "scripts.tests.test_runtime_cloud", "scripts.tests.test_runtime_install", "scripts.tests.test_runtime_reconnect", "scripts.tests.test_workbench_benchmark"],
    ["cargo", "test", "--manifest-path", "mobile/src-tauri/Cargo.toml", "--lib", "push_tests"],
    ["cargo", "test", "--manifest-path", "src-tauri/Cargo.toml", "--lib", "--",
     "delivery_gate::tests", "delivery_strict_policy", "delivery_concurrent_replays", "wake_task_bound",
     "delivery_rejects_a_mismatched_branch", "delivery_merges_only_the_captured_commit",
     "concurrent_webhook_replays_create_one_task", "commands::design_preview::tests", "commands::remote_jobs::tests",
     "exited_before_write_surfaces_as_transport_error",
     "health_describes_available_services_over_loopback",
     "budget_warning_does_not_round_up_before_threshold",
     "skipped_delivery_does_not_block_corrected_ci_event",
     "a_worker_that_never_ends_is_stopped_and_retried"],
]

if __name__ == "__main__":
    for command in CHECKS:
        print("+", *command, flush=True)
        subprocess.run(command, cwd=ROOT, check=True)
