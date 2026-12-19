"""Tests for scripts/check_vendored.py — recursive engine parity and
tameru.vendor-manifest/1 verification, against synthetic temp git repos.

Run: ``python -m unittest scripts/test_check_vendored.py``
"""
from __future__ import annotations

import contextlib
import hashlib
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import check_vendored as cv  # noqa: E402


def _git(repo: Path, *args: str) -> str:
    return subprocess.run(
        ["git", "-C", str(repo), *args], check=True,
        capture_output=True, text=True).stdout.strip()


def _init_repo(path: Path) -> None:
    path.mkdir(parents=True, exist_ok=True)
    _git(path, "init", "-q")
    _git(path, "config", "user.email", "test@example.com")
    _git(path, "config", "user.name", "Test")
    _git(path, "config", "commit.gpgsign", "false")


def _commit_all(repo: Path) -> str:
    _git(repo, "add", "-A")
    _git(repo, "commit", "-qm", "snapshot")
    return _git(repo, "rev-parse", "HEAD")


def _write(root: Path, rel: str, data: str | bytes) -> None:
    path = root / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    if isinstance(data, bytes):
        path.write_bytes(data)
    else:
        path.write_text(data, encoding="utf-8", newline="")


def _lf(data: bytes) -> bytes:
    return data.replace(b"\r\n", b"\n")


def _engine_tree(
    files: dict[str, str],
    root_files: dict[str, str] | None = None,
) -> tuple[Path, str]:
    """A temp git checkout whose ``src/tameru`` holds ``files`` (plus any
    repo-root ``root_files`` like ``LICENSE``/``NOTICE``); returns
    (repo, commit)."""
    repo = Path(tempfile.mkdtemp(prefix="cv-engine-")) / "repo"
    _init_repo(repo)
    for rel, text in files.items():
        _write(repo, f"src/tameru/{rel}", text)
    for rel, text in (root_files or {}).items():
        _write(repo, rel, text)
    commit = _commit_all(repo)
    return repo, commit


def _vendor_dir(
    commit: str,
    files: dict[str, str | bytes],
    *,
    vendored_from: str | None = "auto",
) -> Path:
    """A temp vendor/tameru directory; ``__init__.py`` carries
    ``VENDORED_FROM`` (the real commit unless overridden)."""
    vendor = Path(tempfile.mkdtemp(prefix="cv-vendor-")) / "tameru"
    vendor.mkdir(parents=True)
    marker = commit if vendored_from == "auto" else vendored_from
    _write(vendor, "__init__.py",
           f'VENDORED_FROM = "{marker}"\n' if marker else "# no marker\n")
    _write(vendor, "VENDORED.json", "{}")
    for rel, data in files.items():
        _write(vendor, rel, data)
    return vendor


def _entry(rel: str, data: bytes, owner: str = "engine") -> dict:
    payload = _lf(data)
    out = {
        "path": rel,
        "sha256": hashlib.sha256(payload).hexdigest(),
        "size": len(payload),
    }
    if owner != "engine":
        out["owner"] = owner
    return out


def _manifest(files: list[dict], **engine_over: object) -> dict:
    entries = sorted(files, key=lambda e: e["path"].casefold())
    inventory = [
        {"path": e["path"], "sha256": e["sha256"], "size": e["size"]}
        for e in entries if e.get("owner", "engine") == "engine"
    ]
    canon = json.dumps(
        inventory, sort_keys=True, separators=(",", ":"),
        ensure_ascii=True).encode("utf-8")
    engine = {
        "repository": "example/engine",
        "commit": "a" * 40,
        "version": "2.0.0",
        "protocol_version": "4",
        "export_profile": "full",
        "provenance_label": "",
        "manifest_digest": hashlib.sha256(canon).hexdigest(),
    }
    engine.update(engine_over)
    return {
        "schema": "tameru.vendor-manifest/1",
        "engine": engine,
        "files": entries,
        "exceptions": [],
        "denylisted": [],
    }


def _manifest_file(manifest: dict) -> Path:
    path = Path(tempfile.mkdtemp(prefix="cv-manifest-")) / "manifest.json"
    path.write_text(json.dumps(manifest), encoding="utf-8")
    return path


FLAT_ENGINE = {
    "__init__.py": "# engine package init\n",
    "__main__.py": "# engine cli\n",
    "foo.py": "def foo():\n    return 1\n",
    "data.json": '{"k": 1}\n',
}

NESTED_ENGINE = {
    "__init__.py": "# engine package init\n",
    "__main__.py": "# engine cli\n",
    "runtime/__init__.py": "# runtime pkg\n",
    "runtime/session.py": "class Session:\n    pass\n",
    "context_planner/v2/__init__.py": "# planner pkg\n",
    "context_planner/v2/observe.py": "def record():\n    return {}\n",
    "model/schemas/tameru.capabilities-1.json": '{"$id": "tameru.capabilities/1"}\n',
}


def _engine_owned(files: dict[str, str]) -> dict[str, str]:
    """Vendor copies of the engine files (root __init__/__main__ excluded)."""
    return {
        rel: text for rel, text in files.items()
        if rel not in ("__init__.py", "__main__.py")
    }


class EngineParityTest(unittest.TestCase):
    def test_flat_v1_tree_matches(self) -> None:
        repo, commit = _engine_tree(FLAT_ENGINE)
        vendor = _vendor_dir(commit, _engine_owned(FLAT_ENGINE))
        self.assertEqual(cv.verify_against_engine(repo, vendor), [])

    def test_nested_v2_tree_matches_including_json_and_nested_init(self) -> None:
        repo, commit = _engine_tree(NESTED_ENGINE)
        vendor = _vendor_dir(commit, _engine_owned(NESTED_ENGINE))
        self.assertEqual(cv.verify_against_engine(repo, vendor), [])

    def test_crlf_vendor_bytes_compare_lf_normalised(self) -> None:
        repo, commit = _engine_tree(NESTED_ENGINE)
        files = {
            rel: text.replace("\n", "\r\n")
            for rel, text in _engine_owned(NESTED_ENGINE).items()
        }
        vendor = _vendor_dir(commit, files)
        self.assertEqual(cv.verify_against_engine(repo, vendor), [])

    def test_missing_nested_json_reported(self) -> None:
        repo, commit = _engine_tree(NESTED_ENGINE)
        files = _engine_owned(NESTED_ENGINE)
        del files["model/schemas/tameru.capabilities-1.json"]
        vendor = _vendor_dir(commit, files)
        problems = cv.verify_against_engine(repo, vendor)
        self.assertIn("missing: model/schemas/tameru.capabilities-1.json",
                      problems)

    def test_modified_nested_py_reported(self) -> None:
        repo, commit = _engine_tree(NESTED_ENGINE)
        files = dict(_engine_owned(NESTED_ENGINE))
        files["runtime/session.py"] = "class Session:\n    pass  # drift\n"
        vendor = _vendor_dir(commit, files)
        problems = cv.verify_against_engine(repo, vendor)
        self.assertIn("differs: runtime/session.py", problems)

    def test_extra_nested_file_reported_stale(self) -> None:
        repo, commit = _engine_tree(NESTED_ENGINE)
        files = dict(_engine_owned(NESTED_ENGINE))
        files["runtime/extra.py"] = "# not upstream\n"
        vendor = _vendor_dir(commit, files)
        problems = cv.verify_against_engine(repo, vendor)
        self.assertIn("stale: runtime/extra.py", problems)

    def test_missing_vendored_from_rejected(self) -> None:
        repo, commit = _engine_tree(NESTED_ENGINE)
        vendor = _vendor_dir(
            commit, _engine_owned(NESTED_ENGINE), vendored_from=None)
        problems = cv.verify_against_engine(repo, vendor)
        self.assertTrue(any("VENDORED_FROM" in p for p in problems))

    def test_symlink_rejected(self) -> None:
        repo, commit = _engine_tree(NESTED_ENGINE)
        vendor = _vendor_dir(commit, _engine_owned(NESTED_ENGINE))
        target = vendor / "runtime" / "linked.py"
        try:
            os.symlink(vendor / "runtime" / "session.py", target)
        except (OSError, NotImplementedError) as error:
            self.skipTest(f"symlinks unavailable: {error}")
        problems = cv.verify_against_engine(repo, vendor)
        self.assertIn("symlink: runtime/linked.py", problems)

    def test_nested_init_is_checked_not_skipped(self) -> None:
        repo, commit = _engine_tree(NESTED_ENGINE)
        files = dict(_engine_owned(NESTED_ENGINE))
        files["runtime/__init__.py"] = "# tampered\n"
        vendor = _vendor_dir(commit, files)
        problems = cv.verify_against_engine(repo, vendor)
        self.assertIn("differs: runtime/__init__.py", problems)

    def test_license_and_notice_match_engine_root(self) -> None:
        repo, commit = _engine_tree(
            NESTED_ENGINE, {"LICENSE": "MIT License\n", "NOTICE": "note\n"})
        files = dict(_engine_owned(NESTED_ENGINE))
        files["LICENSE"] = "MIT License\n"
        files["NOTICE"] = "note\n"
        vendor = _vendor_dir(commit, files)
        self.assertEqual(cv.verify_against_engine(repo, vendor), [])

    def test_tampered_license_is_drift(self) -> None:
        repo, commit = _engine_tree(
            NESTED_ENGINE, {"LICENSE": "MIT License\n"})
        files = dict(_engine_owned(NESTED_ENGINE))
        files["LICENSE"] = "FORGED LICENSE\n"
        vendor = _vendor_dir(commit, files)
        problems = cv.verify_against_engine(repo, vendor)
        self.assertIn("differs: LICENSE", problems)

    def test_vendor_license_without_engine_license_is_stale(self) -> None:
        repo, commit = _engine_tree(NESTED_ENGINE)
        files = dict(_engine_owned(NESTED_ENGINE))
        files["LICENSE"] = "MIT License\n"
        vendor = _vendor_dir(commit, files)
        problems = cv.verify_against_engine(repo, vendor)
        self.assertIn("stale: LICENSE", problems)

    def test_legacy_tree_without_repo_files_passes(self) -> None:
        repo, commit = _engine_tree(
            NESTED_ENGINE, {"LICENSE": "MIT License\n", "NOTICE": "note\n"})
        vendor = _vendor_dir(commit, _engine_owned(NESTED_ENGINE))
        self.assertEqual(cv.verify_against_engine(repo, vendor), [])

    def test_upstream_git_symlink_is_rejected(self) -> None:
        """A ``120000`` entry under ``src/tameru`` is a symlink whose blob
        holds the target text — refused, not compared as package data."""
        repo, _commit = _engine_tree(NESTED_ENGINE)
        blob = repo / "blob-target.txt"
        blob.write_text("runtime/session.py\n", encoding="utf-8")
        sha = _git(repo, "hash-object", "-w", "blob-target.txt")
        _git(repo, "update-index", "--add", "--cacheinfo",
             f"120000,{sha},src/tameru/schemas/current.json")
        _git(repo, "commit", "-qm", "symlink")
        commit = _git(repo, "rev-parse", "HEAD")
        files = dict(_engine_owned(NESTED_ENGINE))
        files["schemas/current.json"] = '{"link": true}\n'
        vendor = _vendor_dir(commit, files)
        problems = cv.verify_against_engine(repo, vendor)
        self.assertIn("symlink: schemas/current.json", problems)

    def test_non_ascii_engine_path_is_seen(self) -> None:
        files = dict(NESTED_ENGINE)
        files["schemas/café.json"] = '{"unicode": true}\n'
        repo, commit = _engine_tree(files)
        owned = _engine_owned(files)
        del owned["schemas/café.json"]
        vendor = _vendor_dir(commit, owned)
        problems = cv.verify_against_engine(repo, vendor)
        self.assertIn("missing: schemas/café.json", problems)
        owned["schemas/café.json"] = '{"unicode": true}\n'
        vendor2 = _vendor_dir(commit, owned)
        self.assertEqual(cv.verify_against_engine(repo, vendor2), [])

    def test_engine_mode_success_names_the_verified_commit(self) -> None:
        # The CLI contract the TS parity test asserts on: a clean
        # ``--engine`` run reports ``matches engine commit <sha>``, the
        # VENDORED_FROM identity it actually verified — not the checkout
        # path, which says nothing about what was compared.
        repo, commit = _engine_tree(FLAT_ENGINE)
        vendor = _vendor_dir(commit, _engine_owned(FLAT_ENGINE))
        out = io.StringIO()
        with patch.object(
            sys, "argv",
            ["check_vendored.py", "--engine", str(repo),
             "--vendor-dir", str(vendor)],
        ), contextlib.redirect_stdout(out):
            self.assertEqual(cv.main(), 0)
        self.assertIn(f"matches engine commit {commit}", out.getvalue())


class ManifestParityTest(unittest.TestCase):
    def _nested_vendor(self) -> tuple[dict[str, bytes], Path]:
        """Vendor files as bytes plus a scratch dir is built per-test."""
        files = {
            rel: text.encode("utf-8")
            for rel, text in _engine_owned(NESTED_ENGINE).items()
        }
        return files, Path(tempfile.mkdtemp(prefix="cv-mv-"))

    def _write_vendor(self, root: Path, files: dict[str, bytes]) -> Path:
        vendor = root / "tameru"
        vendor.mkdir(parents=True, exist_ok=True)
        _write(vendor, "__init__.py", "# host init\n")
        _write(vendor, "VENDORED.json", "{}")
        for rel, data in files.items():
            _write(vendor, rel, data)
        return vendor

    def test_real_manifest_from_nested_tree_verifies_cleanly(self) -> None:
        payloads, scratch = self._nested_vendor()
        entries = [_entry(rel, data) for rel, data in payloads.items()]
        entries += [
            {"path": "__init__.py", "owner": "host"},
            {"path": "VENDORED.json", "owner": "host"},
        ]
        manifest = _manifest(entries)
        vendor = self._write_vendor(scratch, payloads)
        self.assertEqual(
            cv.verify_against_manifest(_manifest_file(manifest), vendor), [])

    def test_tampered_manifest_digest_rejected(self) -> None:
        payloads, scratch = self._nested_vendor()
        entries = [_entry(rel, data) for rel, data in payloads.items()]
        manifest = _manifest(entries)
        bad = json.loads(json.dumps(manifest))
        bad["engine"]["manifest_digest"] = "0" * 64
        vendor = self._write_vendor(scratch, payloads)
        problems = cv.verify_against_manifest(_manifest_file(bad), vendor)
        self.assertTrue(
            any("manifest_digest" in p for p in problems), problems)

    def test_denylisted_engine_version_fails_closed(self) -> None:
        payloads, scratch = self._nested_vendor()
        entries = [_entry(rel, data) for rel, data in payloads.items()]
        manifest = _manifest(entries, version="1.10.0")
        manifest["denylisted"] = [{
            "kind": "version", "value": "1.10.0",
            "reason": "recalled build",
        }]
        vendor = self._write_vendor(scratch, payloads)
        problems = cv.verify_against_manifest(_manifest_file(manifest), vendor)
        self.assertTrue(any(p.startswith("denylisted:") for p in problems),
                        problems)

    def test_path_traversal_entry_rejected(self) -> None:
        payloads, scratch = self._nested_vendor()
        entries = [_entry(rel, data) for rel, data in payloads.items()]
        entries.append({"path": "../escape.py", "sha256": "0" * 64,
                        "size": 0})
        manifest = _manifest(entries)
        vendor = self._write_vendor(scratch, payloads)
        problems = cv.verify_against_manifest(_manifest_file(manifest), vendor)
        self.assertTrue(any("unsafe or missing path" in p for p in problems),
                        problems)

    def test_case_colliding_manifest_paths_rejected(self) -> None:
        payloads, scratch = self._nested_vendor()
        entries = [_entry(rel, data) for rel, data in payloads.items()]
        entries.append(_entry("Runtime/SESSION.py", b"x"))
        # a real entry already exists at runtime/session.py -> casefold dup
        manifest = _manifest(entries)
        vendor = self._write_vendor(scratch, payloads)
        problems = cv.verify_against_manifest(_manifest_file(manifest), vendor)
        self.assertTrue(any("case-colliding" in p for p in problems), problems)

    def test_missing_and_modified_and_extra_files_reported(self) -> None:
        payloads, scratch = self._nested_vendor()
        entries = [_entry(rel, data) for rel, data in payloads.items()]
        manifest = _manifest(entries)
        vendor = self._write_vendor(scratch, payloads)
        # remove one file, modify another, add an unlisted one
        (vendor / "model" / "schemas" / "tameru.capabilities-1.json").unlink()
        _write(vendor, "runtime/session.py", "class Session:\n    pass  # x\n")
        _write(vendor, "runtime/surprise.py", "# extra\n")
        problems = cv.verify_against_manifest(_manifest_file(manifest), vendor)
        self.assertIn(
            "missing: model/schemas/tameru.capabilities-1.json", problems)
        self.assertIn("differs: runtime/session.py", problems)
        self.assertIn("extra: runtime/surprise.py", problems)

    def test_manifest_mode_symlink_rejected(self) -> None:
        payloads, scratch = self._nested_vendor()
        entries = [_entry(rel, data) for rel, data in payloads.items()]
        manifest = _manifest(entries)
        vendor = self._write_vendor(scratch, payloads)
        target = vendor / "runtime" / "linked.py"
        try:
            os.symlink(vendor / "runtime" / "session.py", target)
        except (OSError, NotImplementedError) as error:
            self.skipTest(f"symlinks unavailable: {error}")
        problems = cv.verify_against_manifest(_manifest_file(manifest), vendor)
        self.assertTrue(any(p.startswith("symlink:") for p in problems),
                        problems)

    def test_bad_schema_and_short_commit_rejected(self) -> None:
        payloads, scratch = self._nested_vendor()
        entries = [_entry(rel, data) for rel, data in payloads.items()]
        manifest = _manifest(entries)
        manifest["schema"] = "tameru.vendor-manifest/2"
        vendor = self._write_vendor(scratch, payloads)
        problems = cv.verify_against_manifest(_manifest_file(manifest), vendor)
        self.assertTrue(any("schema" in p for p in problems), problems)
        manifest2 = _manifest(entries, commit="abc123")
        problems2 = cv.verify_against_manifest(
            _manifest_file(manifest2), vendor)
        self.assertTrue(any("commit" in p for p in problems2), problems2)


class ManifestSchemaTest(unittest.TestCase):
    """``_validate_manifest`` parity with upstream ``tameru.vendor-manifest/1``:
    engine fields, export_profile, exceptions and module_map are all checked
    structurally — with file hashes and ``manifest_digest`` left valid, so a
    rejection can only come from the metadata rules."""

    def _valid(self) -> tuple[dict, Path]:
        files = {
            rel: text.encode("utf-8")
            for rel, text in _engine_owned(NESTED_ENGINE).items()
        }
        scratch = Path(tempfile.mkdtemp(prefix="cv-ms-"))
        vendor = scratch / "tameru"
        vendor.mkdir(parents=True)
        _write(vendor, "__init__.py", "# host init\n")
        _write(vendor, "VENDORED.json", "{}")
        for rel, data in files.items():
            _write(vendor, rel, data)
        entries = [_entry(rel, data) for rel, data in files.items()]
        return _manifest(entries), vendor

    def _problems(self, manifest: dict, vendor: Path) -> list[str]:
        return cv.verify_against_manifest(_manifest_file(manifest), vendor)

    def test_unmutated_manifest_still_passes(self) -> None:
        manifest, vendor = self._valid()
        self.assertEqual(self._problems(manifest, vendor), [])

    def test_missing_export_profile_rejected(self) -> None:
        manifest, vendor = self._valid()
        del manifest["engine"]["export_profile"]
        problems = self._problems(manifest, vendor)
        self.assertTrue(any("export_profile" in p for p in problems), problems)

    def test_invalid_export_profile_rejected(self) -> None:
        manifest, vendor = self._valid()
        manifest["engine"]["export_profile"] = "full-copy"
        problems = self._problems(manifest, vendor)
        self.assertTrue(any("export_profile" in p for p in problems), problems)

    def test_missing_version_and_provenance_label_rejected(self) -> None:
        manifest, vendor = self._valid()
        del manifest["engine"]["version"]
        del manifest["engine"]["provenance_label"]
        problems = self._problems(manifest, vendor)
        self.assertTrue(any("engine.version" in p for p in problems), problems)
        self.assertTrue(any("provenance_label" in p for p in problems),
                        problems)

    def test_empty_engine_field_rejected(self) -> None:
        manifest, vendor = self._valid()
        manifest["engine"]["repository"] = "   "
        problems = self._problems(manifest, vendor)
        self.assertTrue(any("engine.repository" in p for p in problems),
                        problems)

    def test_exception_missing_reason_or_approved_by_rejected(self) -> None:
        manifest, vendor = self._valid()
        manifest["exceptions"] = [
            {"path": "notes.txt", "approved_by": "lead"},
            {"path": "other.txt", "reason": "kept", "approved_by": "  "},
        ]
        problems = self._problems(manifest, vendor)
        self.assertTrue(any("reason" in p for p in problems), problems)
        self.assertTrue(any("approved_by" in p for p in problems), problems)

    def test_valid_exceptions_and_module_map_pass(self) -> None:
        manifest, vendor = self._valid()
        manifest["exceptions"] = [{
            "path": "notes.txt", "reason": "host note", "approved_by": "lead",
        }]
        manifest["module_map"] = {
            "version": 1,
            "components": {"C13": ["tameru.runtime.session"]},
        }
        self.assertEqual(self._problems(manifest, vendor), [])

    def test_non_dict_module_map_rejected(self) -> None:
        manifest, vendor = self._valid()
        manifest["module_map"] = ["tameru.api"]
        problems = self._problems(manifest, vendor)
        self.assertTrue(any("module_map" in p for p in problems), problems)


if __name__ == "__main__":
    unittest.main()
