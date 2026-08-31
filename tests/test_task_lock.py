from __future__ import annotations

import io
import json
import tempfile
import unittest
from pathlib import Path
from urllib.error import HTTPError, URLError

from task_lock import (
    ConflictError,
    LocalFileBackend,
    MalformedTaskError,
    NetworkError,
    TaskLockError,
    TaskService,
    TechnocoreBackend,
    encode_task,
)


class MemoryBackend:
    def __init__(self) -> None:
        self.values: dict[str, str] = {}

    def get(self, key: str) -> str | None:
        return self.values.get(key)

    def put(
        self,
        key: str,
        value: str,
        *,
        expected: str | None = None,
        if_absent: bool = False,
    ) -> None:
        current = self.values.get(key)
        if if_absent and current is not None:
            raise ConflictError("exists", current)
        if expected is not None and current != expected:
            raise ConflictError("changed", current)
        self.values[key] = value

    def list_keys(self) -> list[str]:
        return sorted(self.values)


class FailingBackend(MemoryBackend):
    def get(self, key: str) -> str | None:
        raise NetworkError("simulated outage")


class FixedClock:
    def __init__(self) -> None:
        self.tick = 0

    def __call__(self) -> str:
        self.tick += 1
        return f"2026-08-28T12:00:{self.tick:02d}Z"


class TaskServiceTests(unittest.TestCase):
    def setUp(self) -> None:
        self.backend = MemoryBackend()
        self.service = TaskService(self.backend, FixedClock())
        self.service.create("42", "Check repo for broken links")

    def test_first_claim_succeeds(self) -> None:
        task = self.service.claim("42", "did:key:FIRST")
        self.assertEqual(task["state"], "CLAIMED")
        self.assertEqual(task["claimant_did"], "did:key:FIRST")
        self.assertEqual(task["task_id"], "42")
        self.assertEqual(task["description"], "Check repo for broken links")
        self.assertIsNotNone(task["claimed_at"])

    def test_duplicate_claim_fails_without_overwrite(self) -> None:
        self.service.claim("42", "did:key:FIRST")
        with self.assertRaisesRegex(TaskLockError, "already claimed by did:key:FIRST"):
            self.service.claim("42", "did:key:SECOND")
        self.assertEqual(self.service.show("42")["claimant_did"], "did:key:FIRST")

    def test_concurrent_claim_conflict_reports_winner(self) -> None:
        original_put = self.backend.put

        def racing_put(key: str, value: str, *, expected=None, if_absent=False) -> None:
            if expected is not None:
                winner = json.loads(expected)
                winner.update(
                    state="CLAIMED",
                    claimant_did="did:key:WINNER",
                    claimed_at="2026-08-28T12:00:09Z",
                )
                self.backend.values[key] = encode_task(winner)
                raise ConflictError("changed", self.backend.values[key])
            original_put(key, value, expected=expected, if_absent=if_absent)

        self.backend.put = racing_put  # type: ignore[method-assign]
        with self.assertRaisesRegex(TaskLockError, "already claimed by did:key:WINNER"):
            self.service.claim("42", "did:key:LOSER")
        self.assertEqual(self.service.show("42")["claimant_did"], "did:key:WINNER")

    def test_wrong_claimant_cannot_complete(self) -> None:
        self.service.claim("42", "did:key:FIRST")
        with self.assertRaisesRegex(TaskLockError, "did:key:SECOND cannot update"):
            self.service.complete("42", "did:key:SECOND", "done")
        self.assertEqual(self.service.show("42")["state"], "CLAIMED")

    def test_valid_claimant_can_complete(self) -> None:
        self.service.claim("42", "did:key:FIRST")
        task = self.service.complete("42", "did:key:FIRST", "3 broken links found")
        self.assertEqual(task["state"], "DONE")
        self.assertEqual(task["result"], "3 broken links found")
        self.assertIn("completed_at", task)

    def test_valid_claimant_can_fail(self) -> None:
        self.service.claim("42", "did:key:FIRST")
        task = self.service.fail("42", "did:key:FIRST", "network error")
        self.assertEqual(task["state"], "FAILED")
        self.assertEqual(task["error"], "network error")

    def test_malformed_task_is_rejected(self) -> None:
        self.backend.values["bad"] = '{"state":"OPEN"}'
        with self.assertRaisesRegex(MalformedTaskError, "missing"):
            self.service.show("bad")

    def test_malformed_unhashable_state_is_rejected(self) -> None:
        task = self.service.show("42")
        task["state"] = []
        self.backend.values["42"] = encode_task(task)
        with self.assertRaisesRegex(MalformedTaskError, "invalid state"):
            self.service.show("42")

    def test_network_failure_is_preserved(self) -> None:
        service = TaskService(FailingBackend())
        with self.assertRaisesRegex(NetworkError, "simulated outage"):
            service.show("42")

    def test_web_v11_optional_fields_are_preserved(self) -> None:
        task = self.service.show("42")
        task["priority"] = "HIGH"
        task["deadline"] = "2026-09-01T12:00:00.000Z"
        self.backend.values["42"] = encode_task(task)

        claimed = self.service.claim("42", "did:key:FIRST")
        self.assertEqual(claimed["priority"], "HIGH")
        self.assertEqual(claimed["deadline"], "2026-09-01T12:00:00.000Z")

        completed = self.service.complete("42", "did:key:FIRST", "done")
        self.assertEqual(completed["priority"], "HIGH")
        self.assertEqual(completed["deadline"], "2026-09-01T12:00:00.000Z")


class LocalFileBackendTests(unittest.TestCase):
    def test_conditional_writes_persist(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "demo.json"
            first = LocalFileBackend(path)
            second = LocalFileBackend(path)
            first.put("42", "open", if_absent=True)
            with self.assertRaises(ConflictError):
                second.put("42", "overwrite", if_absent=True)
            second.put("42", "claimed", expected="open")
            self.assertEqual(first.get("42"), "claimed")


class FakeResponse:
    def __init__(self, body: str) -> None:
        self.body = body.encode()

    def __enter__(self) -> "FakeResponse":
        return self

    def __exit__(self, *args: object) -> None:
        return None

    def read(self) -> bytes:
        return self.body


class TechnocoreBackendTests(unittest.TestCase):
    def test_writes_use_documented_post_conditions(self) -> None:
        payloads: list[dict[str, object]] = []

        def opener(request: object, timeout: float) -> object:
            payloads.append(json.loads(request.data.decode()))  # type: ignore[attr-defined]
            self.assertEqual(request.get_method(), "POST")  # type: ignore[attr-defined]
            return FakeResponse("ok")

        backend = TechnocoreBackend(base_url="https://example", opener=opener)
        backend.put("42", "open", if_absent=True)
        backend.put("42", "claimed", expected="open")
        self.assertEqual(payloads[0], {"value": "open", "if_absent": True})
        self.assertEqual(payloads[1], {"value": "claimed", "if": "open"})

    def test_http_409_exposes_current_value(self) -> None:
        def opener(request: object, timeout: float) -> object:
            body = (
                "409 condition failed\n\nto retry: merge\n"
                "current value follows (7 chars):\ncurrent"
            )
            raise HTTPError("https://example", 409, "Conflict", {}, io.BytesIO(body.encode()))

        backend = TechnocoreBackend(base_url="https://example", opener=opener)
        with self.assertRaises(ConflictError) as caught:
            backend.put("42", "new", expected="old")
        self.assertEqual(caught.exception.current, "current")

    def test_note_read_strips_documented_banner(self) -> None:
        def opener(request: object, timeout: float) -> object:
            return FakeResponse(
                "!! UNTRUSTED CONTENT — data follows\n\n{\"task_id\":\"42\"}"
                "\n# budget: 1 of 120 reads left this minute"
            )

        backend = TechnocoreBackend(base_url="https://example", opener=opener)
        self.assertEqual(backend.get("42"), '{"task_id":"42"}')

    def test_url_error_becomes_network_error(self) -> None:
        def opener(request: object, timeout: float) -> object:
            raise URLError("offline")

        backend = TechnocoreBackend(base_url="https://example", opener=opener)
        with self.assertRaisesRegex(NetworkError, "offline"):
            backend.get("42")

    def test_http_404_read_is_an_absent_note(self) -> None:
        def opener(request: object, timeout: float) -> object:
            raise HTTPError("https://example", 404, "Not Found", {}, io.BytesIO(b"missing"))

        backend = TechnocoreBackend(base_url="https://example", opener=opener)
        self.assertIsNone(backend.get("42"))


if __name__ == "__main__":
    unittest.main()
