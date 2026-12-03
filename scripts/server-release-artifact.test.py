"""Exercise the release CLI against isolated Git histories and build outputs."""

import gzip
import hashlib
import io
import json
import os
import subprocess
import sys
import tarfile
import tempfile
import unittest
from pathlib import Path

TOOL = Path(__file__).resolve().with_name("server-release-artifact.py")
IMAGE = "sha256:" + "1" * 64
HEADER = 'generator client { provider = "prisma-client-js" }\ndatasource db { provider = "sqlite"\n url = env("DATABASE_URL") }\n'
MIGRATION = "server/prisma/migrations/20261203000000_test/migration.sql"


class ReleaseArtifactTest(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.repo = self.root / "repo"
        self.repo.mkdir()
        self.archive = self.root / "app.tar.gz"
        self.git("init", "-q")
        self.write(".gitignore", "dist/\n")
        self.write("package.json", '{"version":"1.0.0"}')
        self.write("server/package.json", '{"version":"1.0.0","type":"module"}')
        self.write("client/package.json", '{"version":"1.0.0"}')
        self.write("package-lock.json", '{"packages":{"":{},"client":{},"server":{}}}')
        self.write("server/Dockerfile", "FROM node:22-slim\n")
        self.write("server/prisma/schema.prisma", HEADER)
        self.write("server/src/index.ts", "export {};\n")
        self.write("server/src/agent/app-knowledge.ts", "export {};\n")
        self.write("server/src/index.test.ts", "export {};\n")
        self.write("client/public/dovun.svg", "<svg/>\n")
        self.base = self.commit("base")
        self.write("package.json", '{"version":"1.0.1"}')
        self.write("server/prisma/schema.prisma", HEADER + "model Task {\n id Int @id\n}\n")
        self.write(MIGRATION, "CREATE TABLE Task (id INTEGER PRIMARY KEY);\n")
        self.target = self.commit("app")
        self.write("server/dist/index.js", "export {};\n")
        self.write("server/dist/index.test.js", "test code\n")
        self.write("server/dist/agent/app-knowledge.js", "export {};\n")
        self.write("client/dist/dovun.svg", "<svg/>\n")
        self.write("client/dist/index.html",
                   '<link href="/assets/index-AAAAAAAA.css"><script src="/assets/index-BBBBBBBB.js"></script>')
        self.write("client/dist/offline-worker.js",
                   'const ASSETS = ["/assets/index-AAAAAAAA.css","/assets/index-BBBBBBBB.js"];\n')
        self.write("client/dist/assets/index-AAAAAAAA.css", "body {}\n")
        self.write("client/dist/assets/index-BBBBBBBB.js", "export {};\n")

    def write(self, name, content):
        file = self.repo / name
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_text(content, encoding="utf8")

    def git(self, *args):
        return subprocess.check_output(
            ["git", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
             "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", *args],
            cwd=self.repo, env={**os.environ, "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_CONFIG_NOSYSTEM": "1"},
            text=True,
        ).strip()

    def commit(self, label):
        self.git("add", ".")
        self.git("commit", "-qm", label)
        return self.git("rev-parse", "HEAD")

    def cli(self, action, *args, target=None, base=None, image=IMAGE, error=None):
        result = subprocess.run(
            [sys.executable, "-B", str(TOOL), action, "--target", target or self.target,
             "--base", base or self.base, "--base-image", image, *map(str, args)],
            cwd=self.repo, capture_output=True, text=True,
        )
        if error is not None:
            self.assertNotEqual(0, result.returncode)
            self.assertIn(error, result.stderr)
        else:
            self.assertEqual(0, result.returncode, result.stderr)
        return result.stdout.strip()

    def pack(self):
        return self.cli("pack", self.archive)

    def verify(self, digest, **kwargs):
        return self.cli("verify", "--sha256", digest, self.archive, **kwargs)

    def read_tar(self):
        with tarfile.open(self.archive) as archive:
            return {entry.name: archive.extractfile(entry).read() for entry in archive}

    def repack(self, files, *, extra_member=None, extra_type=tarfile.REGTYPE):
        stream = io.BytesIO()
        with tarfile.open(fileobj=stream, mode="w", format=tarfile.USTAR_FORMAT) as archive:
            for name, content in sorted(files.items()):
                member = tarfile.TarInfo(name)
                member.mode = 0o644
                member.size = len(content)
                archive.addfile(member, io.BytesIO(content))
            if extra_member:
                member = tarfile.TarInfo(extra_member)
                member.type = extra_type
                archive.addfile(member)
        data = gzip.compress(stream.getvalue(), mtime=0)
        self.archive.write_bytes(data)
        return hashlib.sha256(data).hexdigest()

    def test_deterministic_allowlisted_app_and_migrations(self):
        digest = self.pack()
        files = self.read_tar()
        self.assertEqual(set(files), {
            "Dockerfile", "manifest.json", "package.json", "server/package.json",
            "server/dist/index.js", "server/dist/agent/app-knowledge.js", "server/prisma/schema.prisma",
            "client-dist/index.html", "client-dist/offline-worker.js", "client-dist/dovun.svg",
            "client-dist/assets/index-AAAAAAAA.css", "client-dist/assets/index-BBBBBBBB.js", MIGRATION,
        })
        manifest = json.loads(files["manifest.json"])
        self.assertEqual({"revision": self.base, "imageId": IMAGE,
                          "runtimeInputsSha256": manifest["baseline"]["runtimeInputsSha256"]}, manifest["baseline"])
        self.assertEqual(self.target, json.loads(self.verify(digest))["target"])
        second = self.root / "second.tar.gz"
        self.assertEqual(digest, self.cli("pack", second))
        self.assertEqual(self.archive.read_bytes(), second.read_bytes())

    def test_wrong_target_baseline_and_image(self):
        digest = self.pack()
        for kwargs in ({"target": self.base}, {"base": self.target}, {"image": "sha256:" + "2" * 64}):
            self.verify(digest, **kwargs, error="Manifest target, baseline, compatibility or file integrity mismatch")

    def test_external_digest_and_per_file_digest(self):
        digest = self.pack()
        original = self.archive.read_bytes()
        self.archive.write_bytes(original[:-8])
        self.verify(digest, error="SHA-256 mismatch")
        self.archive.write_bytes(original)
        files = self.read_tar()
        files["server/dist/index.js"] += b"\n// changed"
        self.verify(self.repack(files), error="file integrity mismatch")

    def test_unapproved_paths_even_if_manifest_lists_them(self):
        self.pack()
        files = self.read_tar()
        manifest = json.loads(files["manifest.json"])
        for name in ("client-dist/.env", "client-dist/data.db", "server/dist/node_modules/extra.js",
                     "client-dist/../outside.js", "client-dist/assets/stale-XXXXXXXX.js"):
            with self.subTest(name=name):
                payload = {**files, name: b"extra"}
                forged = {**manifest, "files": {**manifest["files"], name: hashlib.sha256(b"extra").hexdigest()}}
                payload["manifest.json"] = (json.dumps(forged, sort_keys=True, separators=(",", ":")) + "\n").encode()
                self.verify(self.repack(payload),
                            error="offline shell" if "/assets/" in name else "Unapproved payload path")

    def test_duplicate_link_and_hidden_tar(self):
        self.pack()
        files = self.read_tar()
        self.verify(self.repack(files, extra_member="Dockerfile"), error="duplicate tar entry")
        self.verify(self.repack(files, extra_member="link", extra_type=tarfile.SYMTYPE), error="Nonregular")
        self.repack(files)
        data = gzip.compress(gzip.decompress(self.archive.read_bytes()) + b"hidden", mtime=0)
        self.archive.write_bytes(data)
        self.verify(hashlib.sha256(data).hexdigest(), error="Noncanonical application tar")

    def test_reject_contaminated_build_outputs_and_checkout(self):
        self.write("server/dist/stale.js", "mixed build")
        self.cli("pack", self.archive, error="Server output does not match")
        (self.repo / "server/dist/stale.js").unlink()
        self.write("client/dist/.env", "synthetic private data")
        self.cli("pack", self.archive, error="Unapproved payload path")
        (self.repo / "client/dist/.env").unlink()
        self.write("client/dist/data.db", "synthetic database")
        self.cli("pack", self.archive, error="Unapproved payload path")
        self.write("server/prisma/schema.prisma", HEADER + "\n// local change")
        self.cli("pack", self.archive, error="modified tracked files")

    def test_runtime_changes_and_unknown_base_stop(self):
        self.cli("check", base="0" * 40, error="Server artifact rejected")
        self.cli("check", image="dovun:mutable", error="verified local Docker image ID")
        self.write("package-lock.json", '{"packages":{"":{},"client":{},"server":{},"node_modules/native":{"version":"2"}}}')
        lock_change = self.commit("dependency change")
        self.cli("check", target=lock_change, error="Runtime inputs changed; stop thin release: package-lock.json")
        self.write("server/Dockerfile", "FROM node:24-slim\n")
        docker_change = self.commit("new runtime")
        self.cli("check", target=docker_change, base=lock_change, error="server/Dockerfile")
        self.write("server/prisma/schema.prisma", HEADER.replace('"prisma-client-js"', '"custom-generator"'))
        prisma_change = self.commit("new generator")
        self.cli("check", target=prisma_change, base=docker_change, error="Unsupported Prisma generator")


if __name__ == "__main__":
    unittest.main()
