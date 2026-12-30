import hashlib
import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import receiver as r


class RemoteTest(unittest.TestCase):
    def test_claims(self):
        claims = dict(repository_id="1484674144", repository=r.REPO, repository_owner_id="237541894",
                      actor_id="237541894", event_name="workflow_dispatch", ref="refs/heads/main",
                      workflow_ref=r.REPO + "/.github/workflows/android-release.yml@refs/heads/main",
                      runner_environment="github-hosted", sha="1"*40, workflow_sha="1"*40, run_id="123")
        r.validate(claims)
        for name in claims:
            with self.subTest(name=name), self.assertRaises(ValueError):
                r.validate({**claims, name: "invalid"})
        with self.assertRaises(ValueError):
            r.validate({**claims, "job_workflow_ref": "another"})

    def test_promotion_requires_same_commit_and_numeric_run(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(r, "WORK", Path(tmp)):
            (r.WORK / "1").mkdir()
            (r.WORK / "1/commit").write_text("old")
            for value in ["1", "../1", "", "1/../../bad"]:
                request = json.dumps(dict(commit="new", verified_run=value, mode="publish"))
                with self.assertRaises(ValueError):
                    r.handle(request, "publish", {"sha": "new"})

    def test_publish(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(r, "SITE", Path(tmp)), \
                 patch.object(r, "LEGACY", Path(tmp)/"legacy"):
            android = r.LEGACY/"android"
            android.mkdir(parents=True)
            (android / "index.html").write_text(
                r.CERT + '../downloads/pi-remote-android-1.0.5.apk pi-remote-android-1.0.5.apk.sha256'
                '<p class="version">1.0.5</p><code id="apk-sha256">' + '0'*64 + '</code>')
            old = dict(packageName=r.PACKAGE, versionCode=6, versionName="1.0.5", signerSha256=r.CERT)
            (android / "latest.json").write_text(json.dumps(old))
            for code in (7, 8):
                stage = r.SITE / str(code)
                stage.mkdir()
                apk = bytes([code])*500
                info = dict(old, versionCode=code, versionName=f"1.0.{code-1}", size=len(apk),
                            sha256=hashlib.sha256(apk).hexdigest())
                (stage / "latest.json").write_text(json.dumps(info))
                (stage / "signed.apk").write_bytes(apk + b"wrong")
                with self.assertRaises(ValueError):
                    r.activate(stage, info, str(code))
                self.assertEqual(r.live()["versionCode"], code-1)
                (stage / "signed.apk").write_bytes(apk)
                r.activate(stage, info, str(code))
                self.assertEqual(r.live(), info)
                path = r.SITE / "current/pi-desktop"
                self.assertIn(info["sha256"], (path/"android/index.html").read_text())
                self.assertEqual((path/"downloads/pi-remote-android-1.0.6.apk").read_bytes(), b"\x07"*500)
                with self.assertRaises(ValueError):
                    r.activate(stage, info, str(code))


if __name__ == "__main__":
    unittest.main(verbosity=2)
