"""Runs the host's fake Ollama (../host/tests/fake_ollama.py) and also writes every /api/chat request it gets to a
file, one JSON body per line, so e2e.js can check what the robot asked the model (step 4: the pinned file).

usage: python ollama.py HOST_DIR REQUESTS_FILE [fake_ollama.py's own options: --port, --control, ...]
"""
import json
import sys

host_dir, requests_file = sys.argv[1], sys.argv[2]
sys.path.insert(0, host_dir + "/tests")

import fake_ollama  # noqa: E402

orig_record = fake_ollama.FakeOllama._record


def record(self, path, body):
    orig_record(self, path, body)
    if body is not None and body.get("messages"):
        with open(requests_file, "a", encoding="utf-8") as f:
            f.write(json.dumps(body) + "\n")


fake_ollama.FakeOllama._record = record
sys.exit(fake_ollama.main(sys.argv[3:]))
