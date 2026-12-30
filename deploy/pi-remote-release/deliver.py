"""Select a monotonically increasing version, then request staging or promotion using GitHub OIDC."""
import base64
import hashlib
import json
import os
import re
import sys
import urllib.parse
import urllib.request
from pathlib import Path

SITE = "https://sub.superlower.bond/pi-desktop/"
CERT = "e8b75f0a3b8597f150a78fd41222b82cdc5bb62483d42b198a396bf16a9d1ba9"


def version():
    path = Path("android/app/build.gradle")
    source = path.read_text()
    with urllib.request.urlopen(SITE + "android/latest.json", timeout=30) as response:
        live = json.load(response)
    if live["signerSha256"] != CERT or live["packageName"] != "cn.pidesktop.remote":
        raise ValueError("Unexpected update feed")
    numbers = lambda name: tuple(map(int, name.split(".")))
    old = numbers(live["versionName"])
    v = numbers(re.search(r"versionName '([0-9.]+)'", source)[1])
    if v <= old:
        v = (*old[:2], old[2] + 1)
    code = max(live["versionCode"] + 1, int(re.search(r"versionCode (\d+)", source)[1]))
    text = re.sub(r"versionCode \d+", f"versionCode {code}", source)
    name = ".".join(map(str, v))
    path.write_text(re.sub(r"versionName '[0-9.]+'", f"versionName '{name}'", text))
    print("PI Remote", name, code)


def deliver():
    mode = os.environ["MODE"]
    data = {"commit": os.environ["GITHUB_SHA"], "mode": mode}
    if mode == "verify":
        apk = Path("package/app-release-unsigned.apk").read_bytes()
        data.update(notes=os.environ["NOTES"].strip(), apk=base64.b64encode(apk).decode())
    elif mode == "publish":
        data.update(verified_run=os.environ["VERIFIED_RUN"].strip())
        if not re.fullmatch(r"[0-9]+", data["verified_run"]):
            raise ValueError("请填写演练的运行编号")
    else:
        raise ValueError("Unknown mode")
    body = json.dumps(data, ensure_ascii=False).encode()
    digest = hashlib.sha256(body).hexdigest()
    query = urllib.parse.urlencode({"audience": "pi-remote:" + mode + ":" + digest})
    oidc = urllib.request.Request(os.environ["ACTIONS_ID_TOKEN_REQUEST_URL"] + "&" + query,
                                  headers={"Authorization": "Bearer " + os.environ["ACTIONS_ID_TOKEN_REQUEST_TOKEN"]})
    with urllib.request.urlopen(oidc, timeout=30) as response:
        token = json.load(response)["value"]
    req = urllib.request.Request(SITE + "_android-release", data=body, headers={
        "Authorization": "Bearer " + token, "Content-Type": "application/json",
        "X-Release-Mode": mode, "X-Release-Digest": digest})
    with urllib.request.urlopen(req, timeout=180) as response:
        result = json.load(response)
    if (result["commit"] != data["commit"] or result["signerSha256"] != CERT or
            result["published"] != (mode == "publish") or
            result["verified_run"] != data.get("verified_run", os.environ["GITHUB_RUN_ID"])):
        raise ValueError("交付回执与请求不符")
    if result["published"]:
        with urllib.request.urlopen(SITE + "android/latest.json", timeout=30) as response:
            live = json.load(response)
        with urllib.request.urlopen(SITE + "downloads/" + result["file"], timeout=45) as response:
            apk = response.read()
        if live["sha256"] != result["sha256"] or hashlib.sha256(apk).hexdigest() != result["sha256"]:
            raise ValueError("公网安装包与已验证的安装包不一致")
    summary = json.dumps(result, indent=2)
    print(summary)
    with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as out:
        out.write("### PI Remote\n\n~~~json\n" + summary + "\n~~~\n")


if __name__ == "__main__":
    {"version": version, "deliver": deliver}[sys.argv[1]]()
