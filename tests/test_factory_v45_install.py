"""Regression check: Factory v4.5 Final files are installed and pinned."""
import pathlib
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[1]


class FactoryInstall(unittest.TestCase):
    def test_factory_md_pins_v45_final(self):
        text = (ROOT / "FACTORY.md").read_text()
        self.assertIn("Factory Pin:** v4.5 Final", text)
        self.assertIn("Paid-minute budget", text)

    def test_corrected_gates_present_and_executable(self):
        for name in ("control.py", "pr-playbook-gate.sh", "review-verdict-gate.sh",
                     "review_verdict.py", "regression-proof-gate.sh", "deadman-check.sh",
                     "test-factory-v4.5-corrections.sh"):
            p = ROOT / "scripts" / "factory" / name
            self.assertTrue(p.is_file(), name)
            self.assertTrue(p.stat().st_mode & 0o111, name + " not executable")

    def test_pr_gate_workflow_is_self_hosted_and_pinned(self):
        wf = (ROOT / ".github" / "workflows-disabled" / "factory-v45-gates.yml.disabled").read_text()
        self.assertIn("flight-local", wf)
        self.assertNotIn("ubuntu-", wf)
        self.assertIn("actions/checkout@11d5960a326750d5838078e36cf38b85af677262", wf)
        self.assertIn("persist-credentials: false", wf)


if __name__ == "__main__":
    unittest.main()
