#!/usr/bin/env python3
"""Technocore Task Lock: tiny task claiming with conditional KV writes."""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import tempfile
from contextlib import contextmanager
from copy import deepcopy
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable, Iterator, Protocol
from urllib.error import HTTPError, URLError
from urllib.parse import quote
from urllib.request import Request, urlopen


STATES = {"OPEN", "CLAIMED", "DONE", "FAILED"}
NAME_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,47}$")
DID_RE = re.compile(r"^did:key:[A-Za-z0-9._:-]{1,200}$")
READ_BANNER_SEPARATOR = "\n\n"
CONFLICT_VALUE_MARKER = "current value follows ("
DEFAULT_NAMESPACE = "technocore-task-lock"
DEFAULT_BASE_URL = "https://technocore.chat"
DEFAULT_DEMO_FILE = ".task_lock_demo.json"


class TaskLockError(Exception):
    """Base class for expected, user-facing errors."""


class ConflictError(TaskLockError):
    """A conditional write lost a race."""

    def __init__(self, message: str, current: str | None = None) -> None:
        super().__init__(message)
        self.current = current


class StoreError(TaskLockError):
    """A storage backend failed."""


class NetworkError(StoreError):
    """Technocore could not be reached."""


class NotFoundError(StoreError):
    """A Technocore note does not exist."""


class MalformedTaskError(TaskLockError):
    """Stored task data is invalid or inconsistent."""


class Backend(Protocol):
    def get(self, key: str) -> str | None: ...

    def put(
        self,
        key: str,
        value: str,
        *,
        expected: str | None = None,
        if_absent: bool = False,
    ) -> None: ...

    def list_keys(self) -> list[str]: ...


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def validate_name(value: str, label: str) -> str:
    if not NAME_RE.fullmatch(value):
        raise TaskLockError(
            f"invalid {label} {value!r}; use 1-48 lowercase letters, digits, '_' or '-', "
            "starting with a letter or digit"
        )
    return value


def validate_did(value: str) -> str:
    if not DID_RE.fullmatch(value):
        raise TaskLockError("claimant must be a single-line did:key value")
    return value


def encode_task(task: dict[str, object]) -> str:
    value = json.dumps(task, ensure_ascii=False, separators=(",", ":"), sort_keys=True)
    if len(value) > 8192:
        raise TaskLockError("task is too large for Technocore's 8192-character note limit")
    return value


def decode_task(raw: str, expected_id: str | None = None) -> dict[str, object]:
    try:
        task = json.loads(raw)
    except (json.JSONDecodeError, TypeError) as exc:
        raise MalformedTaskError("stored task is not valid JSON") from exc
    if not isinstance(task, dict):
        raise MalformedTaskError("stored task must be a JSON object")

    required = {"version", "task_id", "description", "state"}
    missing = sorted(required - task.keys())
    if missing:
        raise MalformedTaskError(f"stored task is missing: {', '.join(missing)}")
    if task["version"] != 1:
        raise MalformedTaskError("stored task has an unsupported version")
    if not isinstance(task["task_id"], str) or not NAME_RE.fullmatch(task["task_id"]):
        raise MalformedTaskError("stored task has an invalid task_id")
    if expected_id is not None and task["task_id"] != expected_id:
        raise MalformedTaskError("stored task_id does not match its Technocore key")
    if not isinstance(task["description"], str) or not task["description"].strip():
        raise MalformedTaskError("stored task has an invalid description")
    if not isinstance(task["state"], str) or task["state"] not in STATES:
        raise MalformedTaskError("stored task has an invalid state")

    state = task["state"]
    claimant = task.get("claimant_did")
    claimed_at = task.get("claimed_at")
    if state == "OPEN":
        if claimant is not None or claimed_at is not None:
            raise MalformedTaskError("OPEN task unexpectedly has claim data")
    else:
        if not isinstance(claimant, str) or not DID_RE.fullmatch(claimant):
            raise MalformedTaskError(f"{state} task has an invalid claimant_did")
        if not isinstance(claimed_at, str) or not claimed_at:
            raise MalformedTaskError(f"{state} task has an invalid claimed_at timestamp")
    if state == "DONE" and (
        not isinstance(task.get("completed_at"), str) or not isinstance(task.get("result"), str)
    ):
        raise MalformedTaskError("DONE task is missing completion data")
    if state == "FAILED" and (
        not isinstance(task.get("failed_at"), str) or not isinstance(task.get("error"), str)
    ):
        raise MalformedTaskError("FAILED task is missing failure data")
    return task


class LocalFileBackend:
    """Small, locked JSON store used by the default safe demo mode."""

    def __init__(self, path: str | Path) -> None:
        self.path = Path(path)
        self.lock_path = self.path.with_name(self.path.name + ".lock")

    @contextmanager
    def _locked(self) -> Iterator[None]:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self.lock_path.open("a+b") as lock_file:
            lock_file.seek(0, os.SEEK_END)
            if lock_file.tell() == 0:
                lock_file.write(b"\0")
                lock_file.flush()
            lock_file.seek(0)
            if os.name == "nt":
                import msvcrt

                msvcrt.locking(lock_file.fileno(), msvcrt.LK_LOCK, 1)
                try:
                    yield
                finally:
                    lock_file.seek(0)
                    msvcrt.locking(lock_file.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                import fcntl

                fcntl.flock(lock_file.fileno(), fcntl.LOCK_EX)
                try:
                    yield
                finally:
                    fcntl.flock(lock_file.fileno(), fcntl.LOCK_UN)

    def _read_unlocked(self) -> dict[str, str]:
        if not self.path.exists():
            return {}
        try:
            document = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            raise StoreError(f"cannot read demo store {self.path}: {exc}") from exc
        if not isinstance(document, dict) or not all(
            isinstance(key, str) and isinstance(value, str) for key, value in document.items()
        ):
            raise StoreError(f"demo store {self.path} is malformed")
        return document

    def _write_unlocked(self, document: dict[str, str]) -> None:
        temp_name: str | None = None
        try:
            with tempfile.NamedTemporaryFile(
                "w", encoding="utf-8", dir=self.path.parent, delete=False
            ) as temp_file:
                temp_name = temp_file.name
                json.dump(document, temp_file, ensure_ascii=False, indent=2, sort_keys=True)
                temp_file.write("\n")
                temp_file.flush()
                os.fsync(temp_file.fileno())
            os.replace(temp_name, self.path)
        except OSError as exc:
            if temp_name:
                try:
                    Path(temp_name).unlink(missing_ok=True)
                except OSError:
                    pass
            raise StoreError(f"cannot write demo store {self.path}: {exc}") from exc

    def get(self, key: str) -> str | None:
        with self._locked():
            return self._read_unlocked().get(key)

    def put(
        self,
        key: str,
        value: str,
        *,
        expected: str | None = None,
        if_absent: bool = False,
    ) -> None:
        with self._locked():
            document = self._read_unlocked()
            current = document.get(key)
            if if_absent and current is not None:
                raise ConflictError("task already exists", current)
            if expected is not None and current != expected:
                raise ConflictError("task changed concurrently", current)
            document[key] = value
            self._write_unlocked(document)

    def list_keys(self) -> list[str]:
        with self._locked():
            return sorted(self._read_unlocked())


class TechnocoreBackend:
    """Technocore's documented public KV note interface."""

    def __init__(
        self,
        namespace: str = DEFAULT_NAMESPACE,
        base_url: str = DEFAULT_BASE_URL,
        timeout: float = 10.0,
        opener: Callable[..., object] = urlopen,
    ) -> None:
        self.namespace = validate_name(namespace, "namespace")
        self.base_url = base_url.rstrip("/")
        if not self.base_url.startswith(("https://", "http://")):
            raise TaskLockError("base URL must start with http:// or https://")
        self.timeout = timeout
        self.opener = opener

    def _url(self, key: str | None = None) -> str:
        url = f"{self.base_url}/kv/{quote(self.namespace, safe='')}"
        if key is not None:
            url += f"/{quote(key, safe='')}"
        return url

    @staticmethod
    def _read_body(response: object) -> str:
        data = response.read()  # type: ignore[attr-defined]
        return data.decode("utf-8", errors="replace")

    def _open(self, request: Request) -> str:
        try:
            with self.opener(request, timeout=self.timeout) as response:  # type: ignore[attr-defined]
                return self._read_body(response)
        except HTTPError as exc:
            body = exc.read().decode("utf-8", errors="replace")
            if exc.code == 409:
                raise ConflictError("Technocore conditional write returned HTTP 409", self._conflict_value(body))
            if exc.code == 404:
                raise NotFoundError("Technocore note does not exist") from exc
            raise StoreError(f"Technocore returned HTTP {exc.code}: {body.strip()}") from exc
        except (URLError, TimeoutError, OSError) as exc:
            reason = getattr(exc, "reason", exc)
            raise NetworkError(f"cannot reach Technocore: {reason}") from exc

    @staticmethod
    def _conflict_value(body: str) -> str | None:
        marker_at = body.find(CONFLICT_VALUE_MARKER)
        if marker_at < 0:
            return None
        value_at = body.find("\n", marker_at)
        return body[value_at + 1 :] if value_at >= 0 else None

    @staticmethod
    def _note_value(body: str) -> str:
        if READ_BANNER_SEPARATOR not in body:
            raise StoreError("unexpected Technocore note response (missing trust banner)")
        value = body.split(READ_BANNER_SEPARATOR, 1)[1]
        budget_at = value.find("\n# budget:")
        return value[:budget_at] if budget_at >= 0 else value

    def get(self, key: str) -> str | None:
        validate_name(key, "task id")
        request = Request(self._url(key), headers={"Accept": "text/plain"}, method="GET")
        try:
            return self._note_value(self._open(request))
        except NotFoundError:
            return None

    def put(
        self,
        key: str,
        value: str,
        *,
        expected: str | None = None,
        if_absent: bool = False,
    ) -> None:
        validate_name(key, "task id")
        payload: dict[str, object] = {"value": value}
        if if_absent:
            payload["if_absent"] = True
        elif expected is not None:
            payload["if"] = expected
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        request = Request(
            self._url(key),
            data=data,
            headers={"Accept": "text/plain", "Content-Type": "application/json"},
            method="POST",
        )
        self._open(request)

    def list_keys(self) -> list[str]:
        request = Request(self._url(), headers={"Accept": "application/json"}, method="GET")
        body = self._open(request)
        try:
            document = json.loads(body)
            keys = document["keys"]
            if not isinstance(keys, list) or not all(isinstance(key, str) for key in keys):
                raise ValueError
            return sorted(keys)
        except (json.JSONDecodeError, KeyError, TypeError, ValueError):
            prefix = f"/kv/{self.namespace}/"
            return sorted(
                line[len(prefix) :]
                for line in body.splitlines()
                if line.startswith(prefix) and NAME_RE.fullmatch(line[len(prefix) :])
            )


class TaskService:
    def __init__(self, backend: Backend, clock: Callable[[], str] = utc_now) -> None:
        self.backend = backend
        self.clock = clock

    def create(self, task_id: str, description: str) -> dict[str, object]:
        validate_name(task_id, "task id")
        if not description.strip():
            raise TaskLockError("description must not be empty")
        task: dict[str, object] = {
            "version": 1,
            "task_id": task_id,
            "description": description,
            "state": "OPEN",
            "claimant_did": None,
            "claimed_at": None,
            "created_at": self.clock(),
        }
        raw = encode_task(task)
        try:
            self.backend.put(task_id, raw, if_absent=True)
        except ConflictError as exc:
            state = self._conflict_state(exc.current)
            suffix = f" (current state: {state})" if state else ""
            raise TaskLockError(f"task {task_id} already exists{suffix}") from exc
        return task

    def show(self, task_id: str) -> dict[str, object]:
        validate_name(task_id, "task id")
        raw = self.backend.get(task_id)
        if raw is None:
            raise TaskLockError(f"task {task_id} does not exist")
        return decode_task(raw, task_id)

    def claim(self, task_id: str, claimant_did: str) -> dict[str, object]:
        validate_name(task_id, "task id")
        validate_did(claimant_did)
        raw = self.backend.get(task_id)
        if raw is None:
            raise TaskLockError(f"task {task_id} does not exist")
        task = decode_task(raw, task_id)
        if task["state"] != "OPEN":
            raise TaskLockError(self._not_open_message(task))

        claimed = deepcopy(task)
        claimed["state"] = "CLAIMED"
        claimed["claimant_did"] = claimant_did
        claimed["claimed_at"] = self.clock()
        try:
            self.backend.put(task_id, encode_task(claimed), expected=raw)
        except ConflictError as exc:
            raise TaskLockError(self._claim_conflict_message(task_id, exc.current)) from exc
        return claimed

    def complete(self, task_id: str, claimant_did: str, result: str) -> dict[str, object]:
        return self._finish(task_id, claimant_did, "DONE", "result", result)

    def fail(self, task_id: str, claimant_did: str, error: str) -> dict[str, object]:
        return self._finish(task_id, claimant_did, "FAILED", "error", error)

    def _finish(
        self, task_id: str, claimant_did: str, state: str, detail_key: str, detail: str
    ) -> dict[str, object]:
        validate_name(task_id, "task id")
        validate_did(claimant_did)
        if not detail.strip():
            raise TaskLockError(f"{detail_key} must not be empty")
        raw = self.backend.get(task_id)
        if raw is None:
            raise TaskLockError(f"task {task_id} does not exist")
        task = decode_task(raw, task_id)
        if task["state"] != "CLAIMED":
            raise TaskLockError(
                f"task {task_id} is {task['state']}; expected CLAIMED before {state.lower()}"
            )
        if task["claimant_did"] != claimant_did:
            raise TaskLockError(
                f"task {task_id} is claimed by {task['claimant_did']}; {claimant_did} cannot update it"
            )

        finished = deepcopy(task)
        finished["state"] = state
        finished[detail_key] = detail
        finished["completed_at" if state == "DONE" else "failed_at"] = self.clock()
        try:
            self.backend.put(task_id, encode_task(finished), expected=raw)
        except ConflictError as exc:
            current_state = self._conflict_state(exc.current)
            suffix = f"; current state is {current_state}" if current_state else ""
            raise TaskLockError(f"task {task_id} changed concurrently; no update was made{suffix}") from exc
        return finished

    def list_tasks(self) -> list[tuple[str, dict[str, object] | MalformedTaskError]]:
        tasks: list[tuple[str, dict[str, object] | MalformedTaskError]] = []
        for key in self.backend.list_keys():
            raw = self.backend.get(key)
            if raw is None:
                continue
            try:
                tasks.append((key, decode_task(raw, key)))
            except MalformedTaskError as exc:
                tasks.append((key, exc))
        return tasks

    @staticmethod
    def _not_open_message(task: dict[str, object]) -> str:
        if task["state"] == "CLAIMED":
            return (
                f"task {task['task_id']} is already claimed by {task['claimant_did']} "
                f"since {task['claimed_at']}"
            )
        return f"task {task['task_id']} is {task['state']}; only OPEN tasks can be claimed"

    @staticmethod
    def _conflict_state(current: str | None) -> str | None:
        if current is None:
            return None
        try:
            task = decode_task(current)
            return str(task["state"])
        except MalformedTaskError:
            return None

    def _claim_conflict_message(self, task_id: str, current: str | None) -> str:
        if current is not None:
            try:
                task = decode_task(current, task_id)
                if task["state"] == "CLAIMED":
                    return self._not_open_message(task)
                return f"task {task_id} changed to {task['state']} before this claim; no overwrite occurred"
            except MalformedTaskError:
                pass
        return f"task {task_id} changed before this claim (HTTP 409); no overwrite occurred"


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="task_lock.py",
        description="Prevent duplicate agent work with Technocore conditional KV writes.",
    )
    parser.add_argument(
        "--remote",
        action="store_true",
        help="use real Technocore KV; the default is the safe local demo store",
    )
    parser.add_argument("--demo-file", default=DEFAULT_DEMO_FILE, help="local demo JSON file")
    parser.add_argument("--namespace", default=DEFAULT_NAMESPACE, help="Technocore KV namespace")
    parser.add_argument("--base-url", default=DEFAULT_BASE_URL, help=argparse.SUPPRESS)
    parser.add_argument("--timeout", type=float, default=10.0, help=argparse.SUPPRESS)
    subparsers = parser.add_subparsers(dest="command", required=True)

    create = subparsers.add_parser("create", help="create an OPEN task")
    create.add_argument("task_id")
    create.add_argument("description")

    show = subparsers.add_parser("show", help="show one task")
    show.add_argument("task_id")

    claim = subparsers.add_parser("claim", help="claim an OPEN task")
    claim.add_argument("task_id")
    claim.add_argument("claimant_did")

    complete = subparsers.add_parser("complete", help="complete your CLAIMED task")
    complete.add_argument("task_id")
    complete.add_argument("claimant_did")
    complete.add_argument("result")

    fail = subparsers.add_parser("fail", help="mark your CLAIMED task FAILED")
    fail.add_argument("task_id")
    fail.add_argument("claimant_did")
    fail.add_argument("error")

    subparsers.add_parser("list", help="list tasks")
    return parser


def _print_task(task: dict[str, object]) -> None:
    print(json.dumps(task, ensure_ascii=False, indent=2, sort_keys=True))


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    try:
        backend: Backend
        if args.remote:
            backend = TechnocoreBackend(args.namespace, args.base_url, args.timeout)
        else:
            backend = LocalFileBackend(args.demo_file)
        service = TaskService(backend)

        if args.command == "create":
            task = service.create(args.task_id, args.description)
            print(f"Created task {task['task_id']} (OPEN).")
        elif args.command == "show":
            _print_task(service.show(args.task_id))
        elif args.command == "claim":
            task = service.claim(args.task_id, args.claimant_did)
            print(f"Claimed task {task['task_id']} for {task['claimant_did']} at {task['claimed_at']}.")
        elif args.command == "complete":
            task = service.complete(args.task_id, args.claimant_did, args.result)
            print(f"Completed task {task['task_id']} as {task['claimant_did']}.")
        elif args.command == "fail":
            task = service.fail(args.task_id, args.claimant_did, args.error)
            print(f"Marked task {task['task_id']} FAILED as {task['claimant_did']}.")
        else:
            tasks = service.list_tasks()
            if not tasks:
                print("No tasks.")
            for key, task in tasks:
                if isinstance(task, MalformedTaskError):
                    print(f"{key}\tMALFORMED\t{task}")
                else:
                    claimant = f"\t{task['claimant_did']}" if task.get("claimant_did") else ""
                    print(f"{key}\t{task['state']}\t{task['description']}{claimant}")
        return 0
    except NetworkError as exc:
        print(f"network error: {exc}", file=sys.stderr)
        return 1
    except (TaskLockError, StoreError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
