import json
import unittest
from scripts.workbench_benchmark import compare, read_trial, template


class BenchmarkTest(unittest.TestCase):
    def setUp(self):
        self.rows = [dict(row, commit="a", environment="same", budget="10", model="m",
                          passed=True, critical=False, seconds=3, interventions=0, rework=0,
                          costUsd=1 if row["side"] == "baseline" else 0.8) for row in template()]

    def test_strict_pairing(self):
        self.assertEqual(len(self.rows), 120)
        for bad in (self.rows[:-1], self.rows + self.rows[:1],
                    [dict(self.rows[0], model="other")] + self.rows[1:]):
            with self.assertRaises(ValueError):
                compare(bad)

    def test_includes_failed_attempts_and_missing_prices(self):
        self.assertTrue(compare(self.rows)["frontend"]["costTargetMet"])
        trial = next(row for row in self.rows if row["side"] == "candidate")
        trial.update(passed=False, seconds=90)
        result = compare(self.rows)["frontend"]
        self.assertFalse(result["costTargetMet"])
        self.assertAlmostEqual(result["candidate"]["costPerPass"], 12 / 14)
        self.assertEqual(result["candidate"]["p95Seconds"], 90)
        trial.update(costUsd=None)
        self.assertIsNone(compare(self.rows)["frontend"]["savings"])

    def test_fixed_criteria_cannot_drift_between_sides(self):
        self.assertEqual(len({r["task"] for r in self.rows}), 20)
        self.rows[0]["acceptance"] = "changed"
        with self.assertRaisesRegex(ValueError, "acceptance"):
            compare(self.rows)

    def test_unpriced_or_failed_attempts_do_not_prove_savings(self):
        for row in self.rows:
            if row["side"] == "candidate":
                row.update(seconds=1, costUsd=None)
        result = compare(self.rows)["frontend"]
        self.assertEqual(result["fasterPairedPasses"], 15)
        self.assertFalse(result["costTargetMet"])

    def test_exact_saving_boundary(self):
        for cost, expected in [(0.0085, True), (0.008500000000001, False)]:
            rows = [dict(r, costUsd=0.01 if r["side"] == "baseline" else cost)
                    for r in self.rows]
            result = compare(rows)["frontend"]
            self.assertEqual(result["costTargetMet"], expected)
            if expected:
                self.assertEqual(result["savings"], 0.15)

    def test_custom_tasks_are_not_fixed_set_evidence(self):
        custom = [dict(r, task="custom-" + r["task"]) for r in self.rows]
        self.assertFalse(compare(custom)["frontend"]["costTargetMet"])
        self.assertFalse(compare(self.rows + custom)["frontend"]["costTargetMet"])

    def test_custom_acceptance_must_match_and_task_must_be_a_string(self):
        rows = [dict(r, task="custom-" + r["task"]) for r in self.rows]
        rows[0]["acceptance"] = "different"
        with self.assertRaises(ValueError):
            compare(rows)
        rows[0]["task"] = []
        with self.assertRaises(ValueError):
            compare(rows)

    def test_decimal_input_just_below_saving_target_is_not_rounded_up(self):
        lines = [json.dumps(dict(row, seconds=0.5, costUsd="price")).replace(
            '"price"', "0.01" if row["side"] == "baseline" else "0.008500000000000000001"
        ) for row in self.rows]
        report = compare(map(read_trial, lines))
        self.assertFalse(report["frontend"]["costTargetMet"])
        self.assertTrue(report["frontend"]["fixedTaskSet"])
        json.dumps(report, allow_nan=False)
